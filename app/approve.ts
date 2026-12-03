import { writesEnabled } from "../config";
import { applyProposal, type ApplyOutcome } from "../changes/apply";
import type { AccDeps } from "../deps";
import type { Plan } from "../changes/types";

const refuse = (message: string): ApplyOutcome => ({ status: "refused", message, rows: [] });

/**
 * The user's click on an approval card. The human is the one clicking (the model has no route here):
 * checks writes, owner, status and — for reductions — the exact typed phrase, then records a
 * single-use approval bound to the preview hash and runs the normal apply engine.
 */
export async function approveFromApp(deps: AccDeps, id: string, phrase: string | undefined): Promise<ApplyOutcome> {
  if (!writesEnabled()) {
    return refuse("ACC writes are off in this window — nothing applied. To turn them on, stop the running ACC Assistant (Ctrl+C in its terminal), then start it from your terminal with: $env:ACC_MCP_WRITES='1'; npm run acc:app");
  }
  const p = await deps.history.getProposal(id);
  if (!p) return refuse(`No proposal ${id}.`);
  if (p.actorEmail.toLowerCase() !== deps.actorEmail.toLowerCase()) return refuse("This proposal belongs to another user — nothing applied.");
  if (p.status !== "proposed") return refuse(`This proposal is ${p.status} — nothing to approve.`);
  const plan = p.payload as Plan;
  if (plan.approvalKind === "written" && (phrase ?? "").trim() !== plan.writtenPhrase) {
    return refuse(`The typed phrase does not match. Type exactly: ${plan.writtenPhrase} — nothing applied.`);
  }
  if (!(await deps.history.recordApproval(id, p.previewHash, "app"))) return refuse("This proposal was already approved once — nothing is applied twice.");
  return applyProposal({ acc: deps.acc, write: deps.write, history: deps.history, actorEmail: deps.actorEmail }, id);
}

/** "Discard" on a card: only a proposal that is still waiting, only by its owner. */
export async function cancelFromApp(deps: AccDeps, id: string): Promise<boolean> {
  const p = await deps.history.getProposal(id);
  if (!p || p.actorEmail.toLowerCase() !== deps.actorEmail.toLowerCase() || p.status !== "proposed") return false;
  await deps.history.finish(id, "cancelled");
  await deps.history.logDecision({
    proposalId: id,
    actorEmail: deps.actorEmail,
    projectId: p.projectId,
    requestText: p.requestText,
    subjectEmail: null,
    outcome: "cancelled",
    chosen: { action: p.action, targetKey: p.targetKey, via: "app" },
  });
  return true;
}
