import path from "node:path";
import { fileURLToPath } from "node:url";
import { buildApp } from "./routes.js";

export * from "./adapters.js";
export * from "./db.js";
export * from "./handoff.js";
export * from "./pr.js";
export * from "./routes.js";
export * from "./scheduler.js";
export * from "./state.js";
export * from "./types.js";
export * from "./usage.js";
export * from "./workflows.js";

const isMain = process.argv[1]
  ? path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
  : false;
if (isMain) {
  const port = Number(process.env.AGENTDESK_PORT ?? 4317);
  const host = process.env.AGENTDESK_HOST ?? "127.0.0.1";
  const dbPath = process.env.AGENTDESK_DB ?? "./agentdesk.db";
  buildApp({ dbPath, serveWeb: true, logger: true }).then(async ({ app }) => {
    await app.listen({ port, host });
    console.log(`AgentDesk server listening on http://${host}:${port}`);
  });
}
