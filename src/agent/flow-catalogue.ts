import type { AgentClient, Catalogue } from "./agent-client";

/**
 * The catalogue read, plus what it proves: a worker that knows flows answered
 * in this process (KTD15). `/api/info` reports `flows` from `proven()`, so a
 * failed read takes the proof back and a rolled-back worker is caught.
 */
export interface FlowCatalogue {
  read(): Promise<Catalogue>;
  proven(): boolean;
}

export function createFlowCatalogue(client: Pick<AgentClient, "readCatalogue">): FlowCatalogue {
  let proven = false;
  return {
    async read() {
      try {
        const catalogue = await client.readCatalogue();
        proven = true;
        return catalogue;
      } catch (err) {
        proven = false;
        throw err;
      }
    },
    proven: () => proven,
  };
}
