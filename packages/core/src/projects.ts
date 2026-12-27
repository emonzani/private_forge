import { type Db, iso, json } from "@pforge/db";
import { badRequest, conflict, newId, notFound, SecretBox } from "@pforge/shared";
import type { ProjectRole, User } from "./auth.ts";
import type { EventBus } from "./events.ts";
import { assertSafeGitRef, ensureGitRepo, type MergePolicy } from "./git.ts";
import { HiveClient, readDocsFolder, type HiveConfig } from "./hive.ts";

export interface Project {
  id: string;
  codePrefix: string;
  nextSeq: number;
  name: string;
  description: string;
  workingDir: string;
  remoteUrl: string | null;
  mainBranch: string;
  featurePrefix: string;
  mergePolicy: MergePolicy;
  docSourceType: "folder" | "hive";
  docsFolder: string | null;
  hiveConfig: { url: string; slug: string; hasApiKey: boolean } | null;
  llmEndpointId: string | null;
  archived: boolean;
  createdBy: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface ProjectMember {
  projectId: string;
  userId: string;
  username: string;
  displayName: string;
  role: ProjectRole;
  createdAt: string;
}

interface ProjectRow {
  id: string;
  code_prefix: string;
  next_seq: number;
  name: string;
  description: string;
  working_dir: string;
  remote_url: string | null;
  main_branch: string;
  feature_prefix: string;
  merge_policy: unknown;
  doc_source_type: "folder" | "hive";
  docs_folder: string | null;
  hive_config: unknown;
  hive_key_enc: string | null;
  llm_endpoint_id: string | null;
  archived: boolean;
  created_by: string | null;
  created_at: unknown;
  updated_at: unknown;
}

const DEFAULT_MERGE_POLICY: MergePolicy = {
  target: "local",
  strategy: "merge",
  approval: "human",
  deleteBranch: true,
};

function toProject(r: ProjectRow): Project {
  const hc = json<{ url: string; slug: string } | null>(r.hive_config, null);
  return {
    id: r.id,
    codePrefix: r.code_prefix,
    nextSeq: r.next_seq,
    name: r.name,
    description: r.description,
    workingDir: r.working_dir,
    remoteUrl: r.remote_url,
    mainBranch: r.main_branch,
    featurePrefix: r.feature_prefix,
    mergePolicy: { ...DEFAULT_MERGE_POLICY, ...json<Partial<MergePolicy>>(r.merge_policy, {}) },
    docSourceType: r.doc_source_type,
    docsFolder: r.docs_folder,
    hiveConfig: hc ? { url: hc.url, slug: hc.slug, hasApiKey: Boolean(r.hive_key_enc) } : null,
    llmEndpointId: r.llm_endpoint_id,
    archived: r.archived,
    createdBy: r.created_by,
    createdAt: iso(r.created_at),
    updatedAt: iso(r.updated_at),
  };
}

export interface ProjectInput {
  name: string;
  codePrefix?: string;
  description?: string;
  workingDir: string;
  remoteUrl?: string | null;
  mainBranch?: string;
  featurePrefix?: string;
  mergePolicy?: Partial<MergePolicy>;
  docsFolder?: string | null;
  hiveConfig?: { url: string; slug: string; apiKey?: string | null } | null;
  llmEndpointId?: string | null;
}

function validateDocSourceXor(docsFolder?: string | null, hiveConfig?: { url: string; slug: string } | null): "folder" | "hive" {
  const hasFolder = Boolean(docsFolder && docsFolder.trim().length > 0);
  const hasHive = Boolean(hiveConfig && hiveConfig.url?.trim() && hiveConfig.slug?.trim());
  if (hasFolder === hasHive) {
    throw badRequest("Exactly one documentation source must be configured: either 'docsFolder' OR 'hiveConfig' (HiveVault), not both and not neither.");
  }
  return hasFolder ? "folder" : "hive";
}

const MERGE_POLICY_VALUES = {
  target: ["local", "remote-direct", "remote-pr", "remote-mr"],
  strategy: ["merge", "squash"],
  approval: ["human", "llm"],
} as const;

/** Unknown values must fail here: downstream any approval that is not "human" would merge without a person. */
function buildMergePolicy(...parts: Array<Partial<MergePolicy> | undefined>): MergePolicy {
  const policy: MergePolicy = Object.assign({ ...DEFAULT_MERGE_POLICY }, ...parts);
  for (const [key, allowed] of Object.entries(MERGE_POLICY_VALUES)) {
    const value = policy[key as keyof typeof MERGE_POLICY_VALUES];
    if (!(allowed as readonly string[]).includes(value)) {
      throw badRequest(`Invalid merge policy ${key} "${String(value)}" (expected ${allowed.join("|")})`);
    }
  }
  return policy;
}

function derivePrefix(name: string): string {
  const clean = name.toUpperCase().replace(/[^A-Z0-9]/g, "");
  return (clean.slice(0, 4) || "PRJ") + Math.floor(10 + Math.random() * 89);
}

export class ProjectService {
  constructor(
    private db: Db,
    private secrets: SecretBox,
    private events: EventBus,
  ) {}

  async listForUser(user: User): Promise<(Project & { myRole: ProjectRole })[]> {
    if (user.role === "admin") {
      const rows = await this.db.query<ProjectRow>(`select * from projects where archived = false order by created_at desc`);
      return rows.map((r) => ({ ...toProject(r), myRole: "owner" as const }));
    }
    const rows = await this.db.query<ProjectRow & { member_role: ProjectRole }>(
      `select p.*, pm.role as member_role
       from projects p join project_members pm on pm.project_id = p.id
       where pm.user_id = $1 and p.archived = false
       order by p.created_at desc`,
      [user.id],
    );
    return rows.map((r) => ({ ...toProject(r), myRole: r.member_role }));
  }

  async get(id: string): Promise<Project> {
    const row = await this.db.one<ProjectRow>(`select * from projects where id = $1`, [id]);
    if (!row) throw notFound("Project not found");
    return toProject(row);
  }

  async create(input: ProjectInput, actor: User): Promise<Project> {
    if (!input.name?.trim()) throw badRequest("Project name is required");
    if (!input.workingDir?.trim()) throw badRequest("Working directory is required");

    const docSourceType = validateDocSourceXor(input.docsFolder, input.hiveConfig);
    const mainBranch = assertSafeGitRef(input.mainBranch?.trim() || "main", "main branch");
    const featurePrefix = assertSafeGitRef(input.featurePrefix?.trim() || "feature-", "feature prefix");
    const codePrefix = (input.codePrefix?.trim().toUpperCase().replace(/[^A-Z0-9]/g, "") || derivePrefix(input.name)).slice(0, 10);

    const existing = await this.db.one(`select id from projects where code_prefix = $1`, [codePrefix]);
    if (existing) throw conflict(`Project code prefix "${codePrefix}" is already in use`);

    const mergePolicy = buildMergePolicy(input.mergePolicy);

    // Initialize git repository if not already initialized
    await ensureGitRepo(input.workingDir, mainBranch, input.remoteUrl);

    const id = newId("prj");
    const hiveJson = docSourceType === "hive" ? { url: input.hiveConfig!.url.trim(), slug: input.hiveConfig!.slug.trim() } : null;
    const hiveKeyEnc = docSourceType === "hive" && input.hiveConfig?.apiKey ? this.secrets.seal(input.hiveConfig.apiKey) : null;

    await this.db.tx(async (tx) => {
      await tx.query(
        `insert into projects (
           id, code_prefix, name, description, working_dir, remote_url, main_branch, feature_prefix,
           merge_policy, doc_source_type, docs_folder, hive_config, hive_key_enc, llm_endpoint_id, created_by
         ) values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15)`,
        [
          id,
          codePrefix,
          input.name.trim(),
          input.description?.trim() ?? "",
          input.workingDir.trim(),
          input.remoteUrl?.trim() || null,
          mainBranch,
          featurePrefix,
          mergePolicy,
          docSourceType,
          docSourceType === "folder" ? input.docsFolder!.trim() : null,
          hiveJson,
          hiveKeyEnc,
          input.llmEndpointId ?? null,
          actor.id,
        ],
      );
      await tx.query(`insert into project_members (project_id, user_id, role) values ($1, $2, 'owner')`, [id, actor.id]);
    });

    const created = await this.get(id);
    this.events.emit({ type: "project.updated", projectId: id, data: { action: "created", project: created } });
    return created;
  }

  async update(id: string, patch: Partial<ProjectInput>): Promise<Project> {
    const cur = await this.db.one<ProjectRow>(`select * from projects where id = $1`, [id]);
    if (!cur) throw notFound("Project not found");

    const nextDocsFolder = patch.docsFolder !== undefined ? patch.docsFolder : cur.docs_folder;
    const curHive = json<{ url: string; slug: string } | null>(cur.hive_config, null);
    const nextHive = patch.hiveConfig !== undefined ? patch.hiveConfig : curHive;
    const docSourceType = validateDocSourceXor(nextDocsFolder, nextHive);

    const nextMain = assertSafeGitRef(patch.mainBranch?.trim() || cur.main_branch, "main branch");
    const nextFeaturePrefix = assertSafeGitRef(patch.featurePrefix?.trim() || cur.feature_prefix, "feature prefix");
    const nextWorkingDir = patch.workingDir?.trim() || cur.working_dir;
    const nextMerge = buildMergePolicy(json<Partial<MergePolicy>>(cur.merge_policy, {}), patch.mergePolicy);
    const nextRemote = patch.remoteUrl !== undefined ? patch.remoteUrl?.trim() || null : cur.remote_url;

    if (patch.workingDir || patch.remoteUrl !== undefined) {
      await ensureGitRepo(nextWorkingDir, nextMain, nextRemote);
    }

    const hiveJson = docSourceType === "hive" && nextHive ? { url: nextHive.url.trim(), slug: nextHive.slug.trim() } : null;
    let hiveKeyEnc = docSourceType === "hive" ? cur.hive_key_enc : null;
    if (docSourceType === "hive" && patch.hiveConfig && patch.hiveConfig.apiKey !== undefined) {
      hiveKeyEnc = patch.hiveConfig.apiKey ? this.secrets.seal(patch.hiveConfig.apiKey) : null;
    }

    await this.db.query(
      `update projects set
         name = $2, description = $3, working_dir = $4, remote_url = $5, main_branch = $6,
         feature_prefix = $7, merge_policy = $8, doc_source_type = $9, docs_folder = $10,
         hive_config = $11, hive_key_enc = $12, llm_endpoint_id = $13, updated_at = now()
       where id = $1`,
      [
        id,
        patch.name?.trim() || cur.name,
        patch.description !== undefined ? patch.description.trim() : cur.description,
        nextWorkingDir,
        nextRemote,
        nextMain,
        nextFeaturePrefix,
        nextMerge,
        docSourceType,
        docSourceType === "folder" ? nextDocsFolder!.trim() : null,
        hiveJson,
        hiveKeyEnc,
        patch.llmEndpointId !== undefined ? patch.llmEndpointId : cur.llm_endpoint_id,
      ],
    );

    const updated = await this.get(id);
    this.events.emit({ type: "project.updated", projectId: id, data: { action: "updated", project: updated } });
    return updated;
  }

  async delete(id: string): Promise<void> {
    await this.db.query(`delete from projects where id = $1`, [id]);
    this.events.emit({ type: "project.updated", projectId: id, data: { action: "deleted" } });
  }

  async nextTaskCode(projectId: string): Promise<string> {
    const row = await this.db.one<{ code_prefix: string; next_seq: number }>(
      `update projects set next_seq = next_seq + 1 where id = $1 returning code_prefix, next_seq - 1 as next_seq`,
      [projectId],
    );
    if (!row) throw notFound("Project not found");
    return `${row.code_prefix}-${row.next_seq}`;
  }

  async listMembers(projectId: string): Promise<ProjectMember[]> {
    const rows = await this.db.query<{
      project_id: string;
      user_id: string;
      username: string;
      display_name: string;
      role: ProjectRole;
      created_at: unknown;
    }>(
      `select pm.project_id, pm.user_id, u.username, u.display_name, pm.role, pm.created_at
       from project_members pm join users u on u.id = pm.user_id
       where pm.project_id = $1 order by pm.created_at asc`,
      [projectId],
    );
    return rows.map((r) => ({
      projectId: r.project_id,
      userId: r.user_id,
      username: r.username,
      displayName: r.display_name,
      role: r.role,
      createdAt: iso(r.created_at),
    }));
  }

  async upsertMember(projectId: string, userId: string, role: ProjectRole): Promise<void> {
    await this.db.query(
      `insert into project_members (project_id, user_id, role) values ($1, $2, $3)
       on conflict (project_id, user_id) do update set role = excluded.role`,
      [projectId, userId, role],
    );
  }

  async removeMember(projectId: string, userId: string): Promise<void> {
    await this.db.query(`delete from project_members where project_id = $1 and user_id = $2`, [projectId, userId]);
  }

  async getHiveClient(projectId: string): Promise<HiveClient | null> {
    const row = await this.db.one<ProjectRow>(`select * from projects where id = $1`, [projectId]);
    if (!row || row.doc_source_type !== "hive") return null;
    const cfg = json<{ url: string; slug: string } | null>(row.hive_config, null);
    if (!cfg) return null;
    const apiKey = row.hive_key_enc ? this.secrets.open(row.hive_key_enc) : null;
    const full: HiveConfig = { url: cfg.url, slug: cfg.slug, apiKey };
    return new HiveClient(full);
  }

  async readProjectDocs(projectId: string, maxChars = 16_000): Promise<string> {
    const row = await this.db.one<ProjectRow>(`select * from projects where id = $1`, [projectId]);
    if (!row) return "";
    if (row.doc_source_type === "folder" && row.docs_folder) {
      return readDocsFolder(row.docs_folder, maxChars);
    }
    const hive = await this.getHiveClient(projectId);
    return hive ? await hive.readContext(maxChars) : "";
  }
}
