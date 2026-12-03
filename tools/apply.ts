import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { AccDeps } from "../deps";
import { gateMode, writesEnabled, type GateMode } from "../config";
import { askApproval } from "../changes/gate";
import { applyProposal } from "../changes/apply";
import { text } from "../text";

export function registerApplyTool(server: McpServer, deps: AccDeps, gate?: GateMode): void {
  server.registerTool(
    "request_apply",
    {
      title: "Ask the user to approve a saved proposal",
      description:
        "Shows the user the exact stored preview and asks them to approve it (a dialog, or their own terminal). The model cannot approve. Only the user's own approval applies the change, once.",
      inputSchema: { proposalId: z.string().uuid() },
    },
    async ({ proposalId }) => {
      if (!writesEnabled()) return text("ACC writes are disabled (ACC_MCP_WRITES is not set) — nothing to approve yet. The proposal stays as it is.");
      const p = await deps.history.getProposal(proposalId);
      if (!p) return text(`Stopped: no proposal ${proposalId}.`);
      if (p.status !== "proposed") return text(`Proposal ${proposalId} is ${p.status} — nothing to approve. Propose again if needed.`);
      const decision = { proposalId, actorEmail: deps.actorEmail, projectId: p.projectId, requestText: p.requestText, subjectEmail: null, chosen: { action: p.action, targetKey: p.targetKey } };
      switch (await askApproval(server, deps.history, p, gate ?? gateMode())) {
        case "app":
          return text(`The approval card for proposal ${proposalId} is showing in the user's ACC Assistant window. Only their click there applies it. Wait for them; do not call request_apply again.`);
        case "terminal":
          return text(
            `Approval must come from the user themself. In their own PowerShell terminal:\n  $env:ACC_MCP_WRITES='1'; npm run acc:apply -- ${proposalId}\nIt shows this same preview and asks them to confirm. Nothing is applied until they do.`,
          );
        case "declined":
          await deps.history.finish(proposalId, "cancelled");
          await deps.history.logDecision({ ...decision, outcome: "cancelled" });
          return text("Cancelled — nothing applied.");
        case "mismatch":
          await deps.history.finish(proposalId, "cancelled");
          await deps.history.logDecision({ ...decision, outcome: "cancelled" });
          return text("The typed phrase did not match — cancelled, nothing applied.");
        case "already":
          return text("This proposal was already approved once — propose again.");
        case "approved":
          return text((await applyProposal({ acc: deps.acc, write: deps.write, history: deps.history, actorEmail: deps.actorEmail }, proposalId)).message);
      }
    },
  );
}
