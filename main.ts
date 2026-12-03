/**
 * ACC permissions assistant — stdio MCP server (Phase 1, the user's own Autodesk login).
 * Run: npm run acc:mcp   (Claude Code registration: see services/acc-mcp/README.md)
 * Read-only unless ACC_MCP_WRITES=1 (Milestone 2).
 */
import path from "node:path";
import dotenv from "dotenv";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { APS_USER_EMAIL } from "@/lib/acc/apsAuth";
import { createDb, storedScopes } from "./db";
import { scrubDotenvSafetyFlags, snapshotSafetyFlags } from "./config";
import { buildDeps } from "./wiring";
import { createAccServer } from "./server";

async function main(): Promise<void> {
  const repoRoot = path.resolve(__dirname, "..", "..");
  process.chdir(repoRoot);
  const shell = snapshotSafetyFlags();
  dotenv.config({ path: path.join(repoRoot, ".env"), quiet: true });
  scrubDotenvSafetyFlags(process.env, shell); // .env can never switch writes on or weaken the gate
  const db = createDb();
  const deps = buildDeps(db, APS_USER_EMAIL, () => storedScopes(db, APS_USER_EMAIL));
  const server = createAccServer(deps);
  await server.connect(new StdioServerTransport());
}

main().catch((error) => {
  // stdout belongs to the MCP protocol; diagnostics go to stderr.
  console.error("[acc-mcp] fatal:", error instanceof Error ? error.message : error);
  process.exit(1);
});
