import { Argument, type Command } from "commander";
import { resolveAllowedOrigins } from "../src/api/middleware/cors.middleware";
import { DESKTOP_ORIGIN, loadBrowserCors, loadDesktopCors, setDesktopCors } from "../src/auth";
import { parseBooleanEnv } from "../src/feature-flags";

export function registerDesktopCommand(program: Command): void {
  program
    .command("desktop")
    .description(`Control CORS for Threadbase Desktop (${DESKTOP_ORIGIN})`)
    .addArgument(new Argument("<action>").choices(["enable", "disable", "status"]))
    .action((action: string) => {
      if (action !== "status") setDesktopCors(action === "enable");

      const cors = process.env.THREADBASE_ALLOW_BROWSER_CORS ?? loadBrowserCors();
      if (parseBooleanEnv(cors) === false) {
        console.log(
          "Desktop CORS is blocked by an explicit browser_cors or THREADBASE_ALLOW_BROWSER_CORS opt-out.",
        );
      } else {
        const allowed = resolveAllowedOrigins(cors, loadDesktopCors())?.has(DESKTOP_ORIGIN);
        console.log(`Desktop CORS for ${DESKTOP_ORIGIN} is configured ${allowed ? "on" : "off"}.`);
      }
      if (action !== "status") {
        console.log(
          "Restart the streamer to apply the change when it is safe to interrupt sessions.",
        );
      }
    });
}
