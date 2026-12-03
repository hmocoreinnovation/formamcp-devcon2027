import { afterEach, describe, expect, it, vi } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { ElicitRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { createAccServer } from "../server";
import { previewHash, renderPreview } from "../changes/preview";
import { planFolderGrant, planRoleChange } from "../changes/plan";
import { createMemoryHistory } from "../store/history";
import type { AccDeps } from "../deps";
import type { AccRead, AccWrite, FolderInfo, Member, PermRow, Role } from "../acc/types";
import type { Plan } from "../changes/types";
import type { ImpactReport } from "../request/assess";
import { ADMIN, ADMIN_SCOPES, textOf } from "./helpers";

const P = "00000000-0000-4000-8000-000000000001";
const VD = ["VIEW", "DOWNLOAD", "COLLABORATE"];
const zero: Role = { id: "zero", name: "Client Engineer", active: true };
const presu: Role = { id: "presu", name: "Presupuestos", active: true };
const folder: FolderInfo = { urn: "urn:scratch", displayName: "scratch", path: ["Project Files", "scratch"], parentUrn: "urn:pf" };
const admin: Member = { id: "u99", autodeskId: null, email: ADMIN, name: "Admin", companyId: "c1", companyName: "H", roleIds: [], status: "active", projectAdmin: true, products: [] };
const ana: Member = { ...admin, id: "u1", email: "alice@x.com", name: "Ana", roleIds: ["zero"], projectAdmin: false };

function setup(answer?: (req: { params: { requestedSchema?: unknown } }) => { action: "accept" | "decline" | "cancel"; content?: Record<string, unknown> }) {
  let after = false;
  const acc: AccRead = {
    getProject: async () => ({ id: P, name: "Sample Project" }),
    getFolder: async () => folder,
    getFolderPermissions: async (): Promise<PermRow[]> => (after ? [{ subjectId: "zero", autodeskId: null, subjectType: "ROLE", name: "Client Engineer", email: null, direct: VD, inherited: [] }] : []),
    listChildFolders: async () => [],
    listProjectMembers: async () => [admin, ana],
    listProjectRoles: async () => [zero, presu],
    listProjectCompanies: async () => [],
  };
  const write: AccWrite = {
    setRolePermission: vi.fn(async () => { after = true; return { kind: "ok" as const, status: 200, body: {} }; }),
    deleteSubject: vi.fn(async () => ({ kind: "ok" as const, status: 200, body: {} })),
    patchMember: vi.fn(async () => ({ kind: "ok" as const, status: 200, body: {} })),
    addMember: vi.fn(async () => ({ kind: "ok" as const, status: 201, body: {} })),
  };
  const history = createMemoryHistory();
  const deps: AccDeps = { acc, write, index: {} as AccDeps["index"], history, roleKnowledge: async () => ({ aliases: [], precedents: [] }), actorEmail: ADMIN, tokenScopes: async () => ADMIN_SCOPES };
  return { deps, write, history, answer };
}

async function connectTo(deps: AccDeps, answer?: Parameters<typeof setup>[0]) {
  const [ct, st] = InMemoryTransport.createLinkedPair();
  await createAccServer(deps).connect(st);
  const client = new Client({ name: "t", version: "0" }, answer ? { capabilities: { elicitation: {} } } : {});
  if (answer) client.setRequestHandler(ElicitRequestSchema, async (req) => answer(req as never));
  await client.connect(ct);
  return client;
}

async function propose(deps: AccDeps, plan: Plan, before: unknown) {
  const hash = previewHash(plan);
  return deps.history.saveProposal({
    action: plan.action, projectId: plan.projectId, targetKey: plan.targetKey, actorEmail: ADMIN, requestText: "t", payload: plan,
    preview: renderPreview(plan, { hash }), previewHash: hash, approvalKind: plan.approvalKind, writtenPhrase: plan.writtenPhrase, beforeState: before,
  });
}

const impact: ImpactReport = {
  project: { id: P, name: "Sample Project" }, folder, requestedTier: "View+Download", requester: null, role: zero,
  roleAccess: { direct: [], inherited: [], effectiveTier: null, status: "insufficient" }, alreadyInPlace: false,
  proposed: { roleId: "zero", tier: "View+Download", actions: VD, op: "create" }, sharers: [], nonRoleRows: [], adminAccess: [], actorIsAdmin: true, sources: [],
};
const grant = () => { const r = planFolderGrant(impact); if (!r.ok) throw new Error(r.reason); return r.plan; };
const grantBefore = { folderUrn: "urn:scratch", roleId: "zero", direct: [], inherited: [] };

describe("request_apply gate", () => {
  afterEach(() => vi.unstubAllEnvs());

  it("refuses up front while ACC writes are disabled", async () => {
    const s = setup();
    const id = await propose(s.deps, grant(), grantBefore);
    const t = textOf(await (await connectTo(s.deps, () => ({ action: "accept", content: { apply: true } }))).callTool({ name: "request_apply", arguments: { proposalId: id } }));
    expect(t).toMatch(/writes are disabled/i);
    expect((await s.history.getProposal(id))?.status).toBe("proposed");
  });

  it("a client without elicitation gets the terminal command", async () => {
    vi.stubEnv("ACC_MCP_WRITES", "1");
    const s = setup();
    const id = await propose(s.deps, grant(), grantBefore);
    const t = textOf(await (await connectTo(s.deps)).callTool({ name: "request_apply", arguments: { proposalId: id } }));
    expect(t).toContain(`npm run acc:apply -- ${id}`);
    expect(s.write.setRolePermission).not.toHaveBeenCalled();
  });

  it("ACC_MCP_GATE=terminal never elicits, even when the client could", async () => {
    vi.stubEnv("ACC_MCP_WRITES", "1");
    vi.stubEnv("ACC_MCP_GATE", "terminal");
    const s = setup();
    const asked = vi.fn(() => ({ action: "accept" as const, content: { apply: true } }));
    const id = await propose(s.deps, grant(), grantBefore);
    const t = textOf(await (await connectTo(s.deps, asked)).callTool({ name: "request_apply", arguments: { proposalId: id } }));
    expect(asked).not.toHaveBeenCalled();
    expect(t).toContain("npm run acc:apply --");
  });

  it("declining cancels and writes nothing", async () => {
    vi.stubEnv("ACC_MCP_GATE", "elicit"); // terminal is the default until V2
    vi.stubEnv("ACC_MCP_WRITES", "1");
    const s = setup();
    const id = await propose(s.deps, grant(), grantBefore);
    const t = textOf(await (await connectTo(s.deps, () => ({ action: "decline" }))).callTool({ name: "request_apply", arguments: { proposalId: id } }));
    expect(t).toMatch(/cancelled — nothing applied/i);
    expect((await s.history.getProposal(id))?.status).toBe("cancelled");
    expect(s.write.setRolePermission).not.toHaveBeenCalled();
  });

  it("accepting applies once; asking again is refused", async () => {
    vi.stubEnv("ACC_MCP_GATE", "elicit"); // terminal is the default until V2
    vi.stubEnv("ACC_MCP_WRITES", "1");
    const s = setup();
    const id = await propose(s.deps, grant(), grantBefore);
    const client = await connectTo(s.deps, () => ({ action: "accept", content: { apply: true } }));
    expect(textOf(await client.callTool({ name: "request_apply", arguments: { proposalId: id } }))).toMatch(/APPLIED/);
    expect(textOf(await client.callTool({ name: "request_apply", arguments: { proposalId: id } }))).toMatch(/is applied — nothing to approve/i);
    expect(s.write.setRolePermission).toHaveBeenCalledTimes(1);
  });

  it("a written approval needs the exact phrase", async () => {
    vi.stubEnv("ACC_MCP_GATE", "elicit"); // terminal is the default until V2
    vi.stubEnv("ACC_MCP_WRITES", "1");
    vi.stubEnv("ACC_MCP_ROLE_REPLACE_VERIFIED", "1");
    const s = setup();
    const plan = planRoleChange(ana, "presu", "replace", [zero, presu], true, { projectId: P, projectName: "Sample Project" });
    if (!plan.ok) throw new Error(plan.reason);
    const id = await propose(s.deps, plan.plan, { userId: "u1", roleIds: ["zero"], companyId: "c1" });
    const t = textOf(await (await connectTo(s.deps, () => ({ action: "accept", content: { phrase: "replace role" } }))).callTool({ name: "request_apply", arguments: { proposalId: id } }));
    expect(t).toMatch(/phrase did not match/i);
    expect(s.write.patchMember).not.toHaveBeenCalled();
  });
});
