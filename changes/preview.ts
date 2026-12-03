import { createHash } from "node:crypto";
import { tierOf } from "../acc/levels";
import type { Plan } from "./types";

/** Canonical JSON (keys sorted at every level) so the hash does not depend on key order. */
function canonical(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(canonical);
  if (v && typeof v === "object") return Object.fromEntries(Object.keys(v as object).sort().map((k) => [k, canonical((v as Record<string, unknown>)[k])]));
  return v;
}

export function previewHash(payload: unknown): string {
  return createHash("sha256").update(JSON.stringify(canonical(payload))).digest("hex");
}

const level = (actions: string[]) => (actions.length ? (tierOf(actions) ?? `custom [${actions.join(", ")}]`) : "none");
const LABEL: Record<Plan["action"], string> = {
  folder_grant: "FOLDER GRANT",
  descendant_corrections: "DESCENDANT CORRECTIONS",
  add_member: "ADD PROJECT MEMBER",
  change_role: "CHANGE ROLE",
  remove_subject_rows: "REMOVE PERSON/COMPANY ROWS",
  revert: "REVERT",
};

/** Server-rendered preview: the exact action, its target and rows. Claude never formats this. */
export function renderPreview(plan: Plan, meta: { id?: string; hash?: string } = {}): string {
  const out = [`${LABEL[plan.action]} · ${plan.projectName} / ${plan.targetLabel}`];
  switch (plan.action) {
    case "folder_grant":
      out.push(`  ${plan.roleName}: ${level([...plan.before.direct, ...plan.before.inherited])} → ${plan.tier} (${plan.op})`);
      out.push(`    actions sent: ${plan.actions.join(", ")}`);
      out.push(`  Covers ${plan.coveredCount} member(s) of ${plan.roleName}; ${plan.gainCount} would gain access (verified).`);
      break;
    case "descendant_corrections":
      out.push(`  ${plan.roleName} → ${plan.tier} on ${plan.rows.length} folder(s):`);
      for (const r of plan.rows) out.push(`    - ${r.path}: ${level([...r.before.direct, ...r.before.inherited])} → ${plan.tier} (${r.op})`);
      break;
    case "add_member":
      out.push(`  ${plan.email} as ${plan.roleName}; company: ${plan.companyName ?? "none — the audit will flag this"}; products: ${plan.products.map((p) => `${p.key}=${p.access}`).join(", ")}`);
      break;
    case "change_role":
      out.push(`  ${plan.name}: ${plan.before.roleNames.join(", ") || "no role"} → ${plan.after.roleNames.join(", ")} (${plan.mode})`);
      break;
    case "remove_subject_rows":
      for (const r of plan.rows) out.push(`  - remove ${r.subjectType} ${r.name}${r.email ? ` <${r.email}>` : ""}: ${level(r.before)}${r.losesAccess ? " — LOSES ACCESS" : ""}`);
      break;
    case "revert":
      for (const r of plan.rows) {
        if (r.kind === "perm_delete") out.push(`  - ${r.label}: ${level(r.current)} → none (remove the role row)`);
        else if (r.kind === "perm_restore") out.push(`  - ${r.label}: ${level(r.current)} → ${level(r.restoreDirect)}`);
        else out.push(`  - ${r.label}: roles ${r.current.join(", ") || "none"} → ${r.restoreRoleIds.join(", ") || "none"}`);
      }
      for (const s of plan.skipped) out.push(`  Not reverted: ${s.key} — ${s.why}`);
      break;
  }
  for (const n of plan.notes ?? []) out.push(`  ${n}`);
  if (plan.flags.length) out.push(`  Flags: ${plan.flags.map((f) => f.toUpperCase()).join(", ")}`);
  if (plan.action === "add_member") out.push("  Cannot be undone: Autodesk sends an invitation email.");
  out.push(`Reversible: ${plan.reversible} — ${plan.reversibleWhy}`);
  if (plan.approvalKind === "written" && plan.writtenPhrase) out.push(`To approve, type exactly: ${plan.writtenPhrase}`);
  const hash = `hash ${(meta.hash ?? "").slice(0, 8) || "--------"}`;
  out.push(meta.id ? `Proposal ${meta.id} · ${hash} · not applied` : `Preview ${hash} · not applied until approved`);
  // One line per entry: names from ACC can never inject extra preview lines (e.g. a fake "not applied").
  return out.map((l) => l.replace(/[\u0000-\u001f\u007f\u0085\u2028\u2029]+/g, " ")).join("\n");
}
