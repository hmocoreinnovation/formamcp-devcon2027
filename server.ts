import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { writesEnabled, type GateMode } from "./config";
import type { AccDeps } from "./deps";
import { missingScopes, OPERATIONS } from "./aps/scopes";
import { text } from "./text";
import { INSTRUCTIONS } from "./knowledge/instructions";
import { registerFindTools } from "./tools/find";
import { registerAssessTool } from "./tools/assess";
import { registerVerifyTool } from "./tools/verify";
import { registerAuditTools } from "./tools/audit";
import { registerCloseTool } from "./tools/close";
import { registerProposeTools } from "./tools/propose";
import { registerApplyTool } from "./tools/apply";
import { registerRoleTools } from "./tools/roles";
import { registerCatalogTool } from "./tools/catalog";
import { registerScriptTool } from "./tools/scripts";
import { registerReachTool } from "./tools/reach";
import { registerRecipes } from "./knowledge/recipes";
import { registerFreshnessTool } from "./tools/freshness";
import { registerRoleMapTool } from "./tools/roleMap";
import { registerFolderAccessTool } from "./tools/folderAccess";
import { registerSensitiveNowTool } from "./tools/sensitiveNow";
import { registerRedFlagsTool } from "./tools/redFlags";
import { registerProjectFactsTool } from "./tools/projectFacts";

export function createAccServer(deps: AccDeps, opts: { gate?: GateMode; brief?: (text: string) => string } = {}): McpServer {
  const server = new McpServer({ name: "acc-mcp", version: "0.1.0" }, { instructions: INSTRUCTIONS });
  // The window's Claude reads short answers (its cards show the detail): every tool's text goes through `brief`.
  if (opts.brief) {
    const brief = opts.brief;
    type Result = { content?: { type: string; text?: string }[] };
    const register = server.registerTool.bind(server) as unknown as (name: string, config: unknown, cb: (...a: unknown[]) => Promise<Result>) => unknown;
    (server as unknown as { registerTool: typeof register }).registerTool = (name, config, cb) =>
      register(name, config, async (...args) => {
        const r = await cb(...args);
        return { ...r, content: (r.content ?? []).map((c) => (c.type === "text" && typeof c.text === "string" ? { ...c, text: brief(c.text) } : c)) };
      });
  }

  server.registerTool(
    "whoami",
    {
      title: "Who am I",
      description: "Show which Autodesk login this server acts as and which operations its scopes allow. Never shows a token.",
    },
    async () => {
      const held = await deps.tokenScopes();
      const lines = [
        `Actor: ${deps.actorEmail}`,
        `Scopes held: ${held || "(none stored)"}`,
        ...OPERATIONS.map((op) => {
          const missing = missingScopes(held, op);
          return `${op}: ${missing.length ? `missing ${missing.join(" ")}` : "ok"}`;
        }),
        `ACC writes: ${writesEnabled() ? "ENABLED" : "disabled"}`,
      ];
      return text(lines.join("\n"));
    },
  );

  registerFindTools(server, deps);
  registerAssessTool(server, deps);
  registerVerifyTool(server, deps);
  registerAuditTools(server, deps);
  registerCloseTool(server, deps);
  registerProposeTools(server, deps);
  registerApplyTool(server, deps, opts.gate);
  registerRoleTools(server, deps);
  registerCatalogTool(server);
  registerScriptTool(server);
  registerReachTool(server, deps);
  registerRecipes(server);
  registerFreshnessTool(server, deps);
  registerRoleMapTool(server, deps);
  registerSensitiveNowTool(server, deps);
  registerRedFlagsTool(server, deps);
  registerProjectFactsTool(server, deps);
  registerFolderAccessTool(server, deps);

  return server;
}
