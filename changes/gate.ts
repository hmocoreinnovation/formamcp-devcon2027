import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { History, Proposal } from "../store/history";
import type { Plan } from "./types";
import type { GateMode } from "../config";

export type GateResult = "approved" | "declined" | "mismatch" | "terminal" | "already" | "app";

/**
 * Ask the human — never the model — to approve the exact stored preview. Uses MCP elicitation
 * (a dialog the client shows the user) unless the gate is forced to the terminal or the client
 * cannot elicit. A recorded approval is bound to the preview hash and usable once.
 */
export async function askApproval(server: McpServer, history: History, p: Proposal, mode: GateMode): Promise<GateResult> {
  if (mode === "app") return "app"; // the window shows the card; only a click there approves
  if (mode === "terminal" || !server.server.getClientCapabilities()?.elicitation) return "terminal";
  const plan = p.payload as Plan; // kind and phrase from the hash-protected payload, not the editable columns
  const written = plan.approvalKind === "written";
  const res = await server.server.elicitInput({
    message: `${p.preview}\n\nProposal ${p.id}`,
    requestedSchema: written
      ? { type: "object", properties: { phrase: { type: "string", title: `Type exactly: ${plan.writtenPhrase}` } }, required: ["phrase"] }
      : { type: "object", properties: { apply: { type: "boolean", title: "Apply this change to ACC" } }, required: ["apply"] },
  }, { timeout: 10 * 60_000 }); // the SDK default (60 s) drops a slower click
  if (res.action !== "accept") return "declined";
  if (written ? res.content?.phrase !== plan.writtenPhrase : res.content?.apply !== true) return written ? "mismatch" : "declined";
  return (await history.recordApproval(p.id, p.previewHash, "elicitation")) ? "approved" : "already";
}
