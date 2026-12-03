import { ACCOUNT_ID } from "../config";
import { ApsError, type ApsClient } from "../aps/client";
import type { AccRead, Company, FolderInfo, Member, PermRow, Role, SubjectType } from "./types";

type Raw = Record<string, unknown>;
const str = (v: unknown): string | null => (typeof v === "string" && v ? v : null);
const strs = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : []);
const bare = (projectId: string) => projectId.replace(/^b\./, "");

export function normalizePermissions(raw: unknown): PermRow[] {
  if (!Array.isArray(raw)) return [];
  return raw.map((r: Raw) => ({
    subjectId: String(r.subjectId ?? ""),
    autodeskId: str(r.autodeskId),
    subjectType: (String(r.subjectType ?? "").toUpperCase() || "USER") as SubjectType,
    name: String(r.name ?? ""),
    email: str(r.email)?.toLowerCase() ?? null,
    direct: strs(r.actions),
    inherited: strs(r.inheritActions),
  }));
}

export function normalizeMember(r: Raw): Member {
  const access = (r.accessLevels ?? r.access_levels ?? {}) as Raw;
  const roles = Array.isArray(r.roles) ? (r.roles as Raw[]) : [];
  const roleIds = strs(r.roleIds);
  return {
    id: String(r.id ?? ""),
    autodeskId: str(r.autodeskId),
    email: String(r.email ?? "").toLowerCase(),
    name: String(r.name ?? [r.firstName, r.lastName].filter(Boolean).join(" ")),
    companyId: str(r.companyId),
    companyName: str(r.companyName),
    roleIds: roleIds.length ? roleIds : roles.map((x) => String(x.id)),
    status: String(r.status ?? ""),
    projectAdmin: Boolean(access.projectAdmin ?? access.project_admin ?? false),
    products: Array.isArray(r.products) ? (r.products as Raw[]).map((p) => ({ key: String(p.key), access: String(p.access) })) : [],
    imageUrl: str(r.imageUrl),
  };
}

export function normalizeRole(r: Raw): Role {
  const name = String(r.name ?? "");
  const status = String(r.status ?? "active").toLowerCase();
  return { id: String(r.id ?? ""), name, active: !/\(removed\)\s*$/i.test(name) && status !== "inactive" && status !== "deleted" };
}

type FolderData = { data?: { id: string; attributes?: Raw; relationships?: { parent?: { data?: { id?: string } } } } };

export function createAccRead(aps: ApsClient): AccRead {
  const folderData = async (p: string, urn: string) =>
    (await aps.get<FolderData>(`/data/v1/projects/b.${bare(p)}/folders/${encodeURIComponent(urn)}`, "folders.read")).data;

  return {
    async listProjects() {
      const rows = await aps.followNext<{ id: string; attributes?: Raw }>(`/project/v1/hubs/b.${ACCOUNT_ID}/projects?page[limit]=200`, "projects.read");
      return rows.map((p) => ({ id: bare(p.id), name: String(p.attributes?.name ?? bare(p.id)) }));
    },
    async getProject(projectId) {
      try {
        const res = await aps.get<{ data?: { id: string; attributes?: Raw } }>(`/project/v1/hubs/b.${ACCOUNT_ID}/projects/b.${bare(projectId)}`, "projects.read");
        return { id: bare(projectId), name: String(res.data?.attributes?.name ?? projectId) };
      } catch (e) {
        // ACC answers 404 (or 403) for a project this login is not a member of; say that plainly.
        if (e instanceof ApsError && (e.status === 404 || e.status === 403)) {
          throw new Error(`your Autodesk login cannot open this project in ACC (${e.message}) — usually it is not a member of the project, so this login can neither read nor change it. A project admin can add it.`);
        }
        throw e;
      }
    },

    async getFolder(projectId, folderUrn) {
      const self = await folderData(projectId, folderUrn);
      if (!self) throw new Error(`folder not found: ${folderUrn}`);
      // A deleted folder still answers 200, marked hidden (verified on a live project 2026-11-30).
      if (self.attributes?.hidden === true) throw new Error(`folder was deleted in ACC (hidden): ${String(self.attributes?.displayName ?? folderUrn)}`);
      const parentUrn = self.relationships?.parent?.data?.id ?? null;
      const path = [String(self.attributes?.displayName ?? self.attributes?.name ?? "")];
      // Walk up to the project root (a handful of calls; folder depth is small). ACC names the root
      // "<projectId>-root-folder" without marking it hidden, and reading the root's parent is 403.
      for (let up = parentUrn; up; ) {
        const node = await folderData(projectId, up);
        const name = String(node?.attributes?.displayName ?? "");
        if (!node || node.attributes?.hidden === true || name.endsWith("-root-folder")) break;
        path.unshift(String(node.attributes?.displayName ?? node.attributes?.name ?? ""));
        up = node.relationships?.parent?.data?.id ?? null;
      }
      return { urn: self.id, displayName: path[path.length - 1], path, parentUrn };
    },

    async getFolderPermissions(projectId, folderUrn) {
      return normalizePermissions(
        await aps.get(`/bim360/docs/v1/projects/${bare(projectId)}/folders/${encodeURIComponent(folderUrn)}/permissions`, "folders.read"),
      );
    },

    async listChildFolders(projectId, parent) {
      const kids = await aps.followNext<{ id: string; attributes?: Raw }>(
        `/data/v1/projects/b.${bare(projectId)}/folders/${encodeURIComponent(parent.urn)}/contents?filter[type]=folders&page[limit]=200`,
        "folders.read",
      );
      return kids.map((k) => {
        const displayName = String(k.attributes?.displayName ?? k.attributes?.name ?? "");
        return { urn: k.id, displayName, path: [...parent.path, displayName], parentUrn: parent.urn };
      });
    },

    async listProjectMembers(projectId) {
      return (await aps.pageAll<Raw>(`/construction/admin/v1/projects/${bare(projectId)}/users`, "members.read")).map(normalizeMember);
    },

    async listProjectRoles(projectId) {
      const raw = await aps.get<unknown>(`/hq/v2/accounts/${ACCOUNT_ID}/projects/${bare(projectId)}/industry_roles`, "members.read");
      return (Array.isArray(raw) ? (raw as Raw[]) : []).map(normalizeRole);
    },

    async listProjectCompanies(projectId) {
      // BIM 360 HQ: the user's own login reads it; the ACC Admin project-companies path answers 404 (checked live
      // 2026-12-01). A plain array, 100 a page.
      const raw: Raw[] = [];
      for (let offset = 0; ; offset += 100) {
        const page = await aps.get<unknown>(`/hq/v1/accounts/${ACCOUNT_ID}/projects/${bare(projectId)}/companies?limit=100&offset=${offset}`, "members.read");
        const rows = Array.isArray(page) ? (page as Raw[]) : [];
        raw.push(...rows);
        if (rows.length < 100) break;
      }
      return raw.map((c): Company => ({ id: String(c.id), name: String(c.name ?? "") }));
    },
  };
}
