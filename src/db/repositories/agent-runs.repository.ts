import type Database from "better-sqlite3";
import type { RuntimeStore } from "../runtime-store";

export const REQUEST_TTL_MS = 30 * 60_000;

/** A multi-agent session the streamer started (`agent_runs`, runtime migration 012). */
export interface AgentRun {
  requestId?: string;
  failureCode?: string;
  failureReason?: string;
  sessionId: string;
  conversationId: string;
  projectPath: string;
  /** The flow's name, or a submitted definition's `name`. */
  flowName: string | null;
  flowVersion: string | null;
  workflowId: string;
  retryKey: string | null;
  requestHash: string;
  status: string;
  latestTurnId: string | null;
  latestEnding: string | null;
  firstMessage: string | null;
  definition: unknown;
  /** Epoch milliseconds. */
  createdAt: number;
}

interface AgentRunRow {
  request_id: string | null;
  failure_code: string | null;
  failure_reason: string | null;
  session_id: string;
  conversation_id: string;
  project_path: string;
  flow_name: string | null;
  flow_version: string | null;
  workflow_id: string;
  retry_key: string | null;
  request_hash: string;
  status: string;
  latest_turn_id: string | null;
  latest_ending: string | null;
  first_message: string | null;
  definition: string | null;
  created_at: number;
}

function toRun(r: AgentRunRow | undefined): AgentRun | null {
  if (!r) return null;
  return {
    ...(r.request_id && { requestId: r.request_id }),
    ...(r.failure_code && { failureCode: r.failure_code, failureReason: r.failure_reason ?? "" }),
    sessionId: r.session_id,
    conversationId: r.conversation_id,
    projectPath: r.project_path,
    flowName: r.flow_name,
    flowVersion: r.flow_version,
    workflowId: r.workflow_id,
    retryKey: r.retry_key,
    requestHash: r.request_hash,
    status: r.status,
    latestTurnId: r.latest_turn_id,
    latestEnding: r.latest_ending,
    firstMessage: r.first_message,
    definition: r.definition === null ? null : JSON.parse(r.definition),
    createdAt: r.created_at,
  };
}

export class AgentRunsRepository {
  private readonly stmts;

  constructor(db: Database.Database) {
    this.stmts = {
      // DO NOTHING on a taken retry key, so two concurrent starts with one key
      // cannot both win: the loser reads the winner's row instead.
      insert: db.prepare(`
        INSERT INTO agent_runs (
          session_id, conversation_id, project_path, flow_name, flow_version, workflow_id,
          retry_key, request_hash, status, latest_turn_id, latest_ending, first_message,
          definition, created_at, request_id
        ) VALUES (
          @session_id, @conversation_id, @project_path, @flow_name, @flow_version, @workflow_id,
          @retry_key, @request_hash, @status, @latest_turn_id, @latest_ending, @first_message,
          @definition, @created_at, @request_id
        ) ON CONFLICT (retry_key) DO NOTHING`),
      get: db.prepare("SELECT * FROM agent_runs WHERE session_id = ?"),
      byRetryKey: db.prepare("SELECT * FROM agent_runs WHERE retry_key = ?"),
      byRequest: db.prepare("SELECT * FROM agent_runs WHERE request_id = ?"),
      pending: db.prepare(
        "SELECT * FROM agent_runs WHERE status = 'awaiting_approval' ORDER BY created_at, rowid",
      ),
      expire:
        db.prepare(`UPDATE agent_runs SET status = 'expired', first_message = NULL, definition = NULL
        WHERE status = 'awaiting_approval' AND created_at <= ?`),
      answer:
        db.prepare(`UPDATE agent_runs SET status = ?, latest_turn_id = ?, first_message = NULL,
        definition = NULL, failure_code = ?, failure_reason = ?
        WHERE request_id = ? AND status = 'awaiting_approval' AND created_at > ?`),
      startFailed:
        db.prepare(`UPDATE agent_runs SET status = 'failed_to_start', failure_code = ?, failure_reason = ?
        WHERE request_id = ? AND status = 'started'`),
      remove: db.prepare("DELETE FROM agent_runs WHERE session_id = ?"),
      listOpen: db.prepare("SELECT * FROM agent_runs WHERE status = 'started' ORDER BY created_at"),
      // A session that resumed nothing names itself, so it is left out here.
      latestResumeOf: db.prepare(
        `SELECT * FROM agent_runs WHERE conversation_id = ? AND session_id <> conversation_id
         ORDER BY created_at DESC LIMIT 1`,
      ),
      recordStatus: db.prepare(
        "UPDATE agent_runs SET status = ? WHERE session_id = ? AND status = 'started'",
      ),
      recordEnding: db.prepare(
        "UPDATE agent_runs SET latest_turn_id = ?, latest_ending = ? WHERE session_id = ?",
      ),
      // An ending for this same run may already be in: a fast run can report it
      // before the send that started it records the turn.
      recordTurn: db.prepare(
        `UPDATE agent_runs SET latest_ending = CASE WHEN latest_turn_id = ? THEN latest_ending END,
           latest_turn_id = ? WHERE session_id = ?`,
      ),
    };
  }

  /** False when another run already holds `run.retryKey`; nothing is written then. */
  insert(run: AgentRun): boolean {
    const result = this.stmts.insert.run({
      request_id: run.requestId ?? null,
      session_id: run.sessionId,
      conversation_id: run.conversationId,
      project_path: run.projectPath,
      flow_name: run.flowName,
      flow_version: run.flowVersion,
      workflow_id: run.workflowId,
      retry_key: run.retryKey,
      request_hash: run.requestHash,
      status: run.status,
      latest_turn_id: run.latestTurnId,
      latest_ending: run.latestEnding,
      first_message: run.firstMessage,
      definition: run.definition == null ? null : JSON.stringify(run.definition),
      created_at: run.createdAt,
    });
    return result.changes === 1;
  }

  get(sessionId: string): AgentRun | null {
    return toRun(this.stmts.get.get(sessionId) as AgentRunRow | undefined);
  }

  findByRetryKey(retryKey: string): AgentRun | null {
    return toRun(this.stmts.byRetryKey.get(retryKey) as AgentRunRow | undefined);
  }

  expireRequests(): void {
    this.stmts.expire.run(Date.now() - REQUEST_TTL_MS);
  }

  getRequest(requestId: string): AgentRun | null {
    this.expireRequests();
    return toRun(this.stmts.byRequest.get(requestId) as AgentRunRow | undefined);
  }

  pendingRequests(): AgentRun[] {
    this.expireRequests();
    return (this.stmts.pending.all() as AgentRunRow[]).map((row) => toRun(row) as AgentRun);
  }

  // Only one phone can win, even if catalogue validation crossed a refusal or the deadline.
  answerRequest(
    requestId: string,
    answer:
      | { status: "refused" }
      | { status: "started"; turnId: string }
      | { status: "failed_to_start"; code: string; reason: string },
  ): boolean {
    const failure = answer.status === "failed_to_start" ? answer : null;
    return (
      this.stmts.answer.run(
        answer.status,
        answer.status === "started" ? answer.turnId : null,
        failure?.code ?? null,
        failure?.reason ?? null,
        requestId,
        Date.now() - REQUEST_TTL_MS,
      ).changes === 1
    );
  }

  startFailed(requestId: string, code: string, reason: string): void {
    this.stmts.startFailed.run(code, reason, requestId);
  }

  remove(sessionId: string): void {
    this.stmts.remove.run(sessionId);
  }

  /** Sessions not ended, which a restart registers again. */
  listOpen(): AgentRun[] {
    return (this.stmts.listOpen.all() as AgentRunRow[]).map((r) => toRun(r) as AgentRun);
  }

  /**
   * The session a conversation was last continued in: the newest one to resume
   * it, then the newest to resume that, and so on. Its own run if none did.
   */
  latestForConversation(conversationId: string): AgentRun | null {
    let latest = this.get(conversationId);
    for (let id = conversationId; ; id = latest.sessionId) {
      const next = toRun(this.stmts.latestResumeOf.get(id) as AgentRunRow | undefined);
      if (!next) return latest;
      latest = next;
    }
  }

  /**
   * The newest session in the resume chain whose transcript still exists.
   * Delete leaves the `agent_runs` row and renames the JSONL away, so the chain
   * walk alone can name a session with nothing left to carry on from. An ended
   * session whose transcript is still there is kept.
   */
  survivingLatestForConversation(
    conversationId: string,
    transcriptExists: (sessionId: string) => boolean,
  ): AgentRun | null {
    const own = this.get(conversationId);
    let surviving = own && transcriptExists(own.sessionId) ? own : null;
    for (let id = conversationId; ; ) {
      const next = toRun(this.stmts.latestResumeOf.get(id) as AgentRunRow | undefined);
      if (!next) return surviving;
      if (transcriptExists(next.sessionId)) surviving = next;
      id = next.sessionId;
    }
  }

  /** `ended` once the session is ended, so a restart leaves it out. */
  recordStatus(sessionId: string, status: string): void {
    this.stmts.recordStatus.run(status, sessionId);
  }

  /** A run the session started; its ending is unknown until it reports one. */
  recordTurn(sessionId: string, turnId: string): void {
    this.stmts.recordTurn.run(turnId, turnId, sessionId);
  }

  /** How the session's latest run ended, as its last progress event said. */
  recordEnding(sessionId: string, turnId: string, ending: string): void {
    this.stmts.recordEnding.run(turnId, ending, sessionId);
  }
}

const repos = new WeakMap<Database.Database, AgentRunsRepository>();

/** One repository per open runtime.db. */
export function agentRunsFor(store: RuntimeStore | null): AgentRunsRepository | null {
  const db = store?.getDatabase();
  if (!db) return null;
  let repo = repos.get(db);
  if (!repo) {
    repo = new AgentRunsRepository(db);
    repos.set(db, repo);
  }
  return repo;
}
