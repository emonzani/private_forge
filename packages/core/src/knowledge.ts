import { asJson, type Db, iso, json } from "@pforge/db";
import { badRequest, conflict, newId, notFound } from "@pforge/shared";
import type { EventBus } from "./events.ts";

export interface GlossaryTerm {
  id: string;
  projectId: string | null;
  term: string;
  definition: string;
  aliases: string[];
  updatedBy: string | null;
  createdAt: string;
  updatedAt: string;
}

export type AdrStatus = "proposed" | "accepted" | "deprecated" | "superseded";
const VALID_ADR_STATUSES: ReadonlySet<string> = new Set(["proposed", "accepted", "deprecated", "superseded"]);

export interface Adr {
  id: string;
  projectId: string;
  number: number;
  title: string;
  status: AdrStatus;
  contextMd: string;
  decisionMd: string;
  consequencesMd: string;
  supersededBy: string | null;
  createdBy: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface RetroFinding {
  category: string;
  severity: "high" | "medium" | "low";
  title: string;
  recommendation: string;
}

export interface Retrospective {
  id: string;
  projectId: string;
  taskId: string | null;
  title: string;
  summary: string;
  findings: RetroFinding[];
  markdown: string;
  createdBy: string | null;
  createdAt: string;
  updatedAt: string;
}

function toGlossaryTerm(r: Record<string, unknown>): GlossaryTerm {
  return {
    id: String(r.id),
    projectId: (r.project_id as string | null) ?? null,
    term: String(r.term),
    definition: String(r.definition),
    aliases: Array.isArray(r.aliases) ? (r.aliases as string[]) : [],
    updatedBy: (r.updated_by as string | null) ?? null,
    createdAt: iso(r.created_at),
    updatedAt: iso(r.updated_at),
  };
}

export class KnowledgeService {
  constructor(
    private db: Db,
    private events: EventBus,
  ) {}

  // --- Glossary (Global: projectId = null, Project: projectId set) ---
  async listGlossary(projectId: string | null, includeGlobal = false): Promise<GlossaryTerm[]> {
    const rows =
      projectId === null
        ? await this.db.query<Record<string, unknown>>(
            `select * from glossary_terms where project_id is null order by lower(term) asc`,
          )
        : includeGlobal
          ? await this.db.query<Record<string, unknown>>(
              `select * from glossary_terms where project_id is null or project_id = $1 order by project_id nulls first, lower(term) asc`,
              [projectId],
            )
          : await this.db.query<Record<string, unknown>>(
              `select * from glossary_terms where project_id = $1 order by lower(term) asc`,
              [projectId],
            );
    return rows.map(toGlossaryTerm);
  }

  async createGlossaryTerm(input: {
    projectId: string | null;
    term: string;
    definition: string;
    aliases?: string[];
    userId?: string | null;
  }): Promise<GlossaryTerm> {
    if (!input.term?.trim() || !input.definition?.trim()) {
      throw badRequest("Term and definition are required");
    }
    // One term per scope (case-insensitive): duplicates would inject conflicting definitions into prompts.
    if (await this.findTermId(input.projectId, input.term)) {
      throw conflict(`Glossary term "${input.term.trim()}" already exists in this scope; edit it instead`);
    }
    const id = newId("gls");
    await this.db.query(
      `insert into glossary_terms (id, project_id, term, definition, aliases, updated_by)
       values ($1, $2, $3, $4, $5, $6)`,
      [id, input.projectId, input.term.trim(), input.definition.trim(), input.aliases ?? [], input.userId ?? null],
    );
    const created = await this.getGlossaryTerm(id);
    this.events.emit({ type: "knowledge.updated", projectId: input.projectId ?? undefined, data: { kind: "glossary" } });
    return created;
  }

  /** Creates or updates a glossary term (case-insensitive match within the same scope). */
  async upsertGlossaryTerm(input: {
    projectId: string | null;
    term: string;
    definition: string;
    aliases?: string[];
    userId?: string | null;
  }): Promise<{ term: GlossaryTerm; action: "created" | "updated" }> {
    if (!input.term?.trim() || !input.definition?.trim()) {
      throw badRequest("Term and definition are required");
    }
    const existingId = await this.findTermId(input.projectId, input.term);
    if (existingId) {
      const updated = await this.updateGlossaryTerm(
        existingId,
        { term: input.term.trim(), definition: input.definition.trim(), aliases: input.aliases },
        input.userId,
      );
      return { term: updated, action: "updated" };
    }
    const created = await this.createGlossaryTerm(input);
    return { term: created, action: "created" };
  }

  private async findTermId(projectId: string | null, term: string): Promise<string | null> {
    const row =
      projectId === null
        ? await this.db.one<{ id: string }>(
            `select id from glossary_terms where project_id is null and lower(term) = lower($1)`,
            [term.trim()],
          )
        : await this.db.one<{ id: string }>(
            `select id from glossary_terms where project_id = $1 and lower(term) = lower($2)`,
            [projectId, term.trim()],
          );
    return row?.id ?? null;
  }

  async updateGlossaryTerm(
    id: string,
    patch: Partial<{ term: string; definition: string; aliases: string[] }>,
    userId?: string | null,
  ): Promise<GlossaryTerm> {
    const cur = await this.db.one<Record<string, unknown>>(`select * from glossary_terms where id = $1`, [id]);
    if (!cur) throw notFound("Glossary term not found");
    if (patch.term?.trim()) {
      const clash = await this.findTermId((cur.project_id as string | null) ?? null, patch.term);
      if (clash && clash !== id) throw conflict(`Glossary term "${patch.term.trim()}" already exists in this scope`);
    }
    if (patch.aliases !== undefined && !Array.isArray(patch.aliases)) throw badRequest("aliases must be an array of strings");
    await this.db.query(
      `update glossary_terms set term = $2, definition = $3, aliases = $4, updated_by = $5, updated_at = now() where id = $1`,
      [
        id,
        patch.term?.trim() || String(cur.term),
        patch.definition?.trim() || String(cur.definition),
        patch.aliases ?? (Array.isArray(cur.aliases) ? cur.aliases : []),
        userId ?? null,
      ],
    );
    const updated = await this.getGlossaryTerm(id);
    this.events.emit({ type: "knowledge.updated", projectId: updated.projectId ?? undefined, data: { kind: "glossary" } });
    return updated;
  }

  async getGlossaryTerm(id: string): Promise<GlossaryTerm> {
    const r = await this.db.one<Record<string, unknown>>(`select * from glossary_terms where id = $1`, [id]);
    if (!r) throw notFound("Glossary term not found");
    return toGlossaryTerm(r);
  }

  async deleteGlossaryTerm(id: string): Promise<void> {
    const cur = await this.db.one<{ project_id: string | null }>(`select project_id from glossary_terms where id = $1`, [id]);
    await this.db.query(`delete from glossary_terms where id = $1`, [id]);
    this.events.emit({ type: "knowledge.updated", projectId: cur?.project_id ?? undefined, data: { kind: "glossary" } });
  }

  async formatGlossaryPrompt(projectId: string): Promise<string> {
    const terms = await this.listGlossary(projectId, true);
    if (!terms.length) return "(Glossary is currently empty)";
    return terms
      .map((t) => {
        const scope = t.projectId ? "Project" : "Global";
        const aliases = t.aliases.length ? ` (aliases: ${t.aliases.join(", ")})` : "";
        return `- **${t.term}** [${scope}]${aliases}: ${t.definition}`;
      })
      .join("\n");
  }

  // --- ADRs ---
  async listAdrs(projectId: string): Promise<Adr[]> {
    const rows = await this.db.query<Record<string, unknown>>(
      `select * from adrs where project_id = $1 order by number desc`,
      [projectId],
    );
    return rows.map(toAdr);
  }

  async createAdr(input: {
    projectId: string;
    title: string;
    status?: AdrStatus;
    contextMd?: string;
    decisionMd?: string;
    consequencesMd?: string;
    userId?: string | null;
  }): Promise<Adr> {
    if (!input.title?.trim()) throw badRequest("ADR title is required");
    const status = input.status ?? "proposed";
    if (!VALID_ADR_STATUSES.has(status)) throw badRequest(`Invalid ADR status: "${String(status)}"`);
    const id = newId("adr");
    await this.db.tx(async (tx) => {
      const maxRow = await tx.one<{ m: number | null }>(`select max(number) as m from adrs where project_id = $1`, [input.projectId]);
      const number = (maxRow?.m ?? 0) + 1;
      await tx.query(
        `insert into adrs (id, project_id, number, title, status, context_md, decision_md, consequences_md, created_by)
         values ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
        [
          id,
          input.projectId,
          number,
          input.title.trim(),
          status,
          input.contextMd ?? "",
          input.decisionMd ?? "",
          input.consequencesMd ?? "",
          input.userId ?? null,
        ],
      );
    });
    const created = toAdr((await this.db.one<Record<string, unknown>>(`select * from adrs where id = $1`, [id]))!);
    this.events.emit({ type: "knowledge.updated", projectId: input.projectId, data: { kind: "adr" } });
    return created;
  }

  /** Creates or updates an ADR matched case-insensitively by (projectId, title) to prevent duplicate entries. */
  async upsertAdr(input: {
    projectId: string;
    title: string;
    status?: AdrStatus;
    contextMd?: string;
    decisionMd?: string;
    consequencesMd?: string;
    userId?: string | null;
  }): Promise<{ adr: Adr; action: "created" | "updated" }> {
    if (!input.title?.trim()) throw badRequest("ADR title is required");
    const existing = await this.db.one<{ id: string }>(
      `select id from adrs where project_id = $1 and lower(title) = lower($2)`,
      [input.projectId, input.title.trim()],
    );
    if (existing) {
      const updated = await this.updateAdr(existing.id, {
        title: input.title.trim(),
        status: input.status,
        contextMd: input.contextMd,
        decisionMd: input.decisionMd,
        consequencesMd: input.consequencesMd,
      });
      return { adr: updated, action: "updated" };
    }
    const created = await this.createAdr(input);
    return { adr: created, action: "created" };
  }

  async updateAdr(
    id: string,
    patch: Partial<{ title: string; status: AdrStatus; contextMd: string; decisionMd: string; consequencesMd: string; supersededBy: string | null }>,
  ): Promise<Adr> {
    const cur = await this.db.one<Record<string, unknown>>(`select * from adrs where id = $1`, [id]);
    if (!cur) throw notFound("ADR not found");
    if (patch.status !== undefined && !VALID_ADR_STATUSES.has(patch.status)) {
      throw badRequest(`Invalid ADR status: "${String(patch.status)}"`);
    }
    await this.db.query(
      `update adrs set title = $2, status = $3, context_md = $4, decision_md = $5, consequences_md = $6, superseded_by = $7, updated_at = now()
       where id = $1`,
      [
        id,
        patch.title?.trim() || String(cur.title),
        patch.status ?? String(cur.status),
        patch.contextMd ?? String(cur.context_md),
        patch.decisionMd ?? String(cur.decision_md),
        patch.consequencesMd ?? String(cur.consequences_md),
        patch.supersededBy !== undefined ? patch.supersededBy : cur.superseded_by,
      ],
    );
    const updated = toAdr((await this.db.one<Record<string, unknown>>(`select * from adrs where id = $1`, [id]))!);
    this.events.emit({ type: "knowledge.updated", projectId: updated.projectId, data: { kind: "adr" } });
    return updated;
  }

  async getAdr(id: string): Promise<Adr> {
    const r = await this.db.one<Record<string, unknown>>(`select * from adrs where id = $1`, [id]);
    if (!r) throw notFound("ADR not found");
    return toAdr(r);
  }

  async deleteAdr(id: string): Promise<void> {
    const cur = await this.db.one<{ project_id: string }>(`select project_id from adrs where id = $1`, [id]);
    await this.db.query(`delete from adrs where id = $1`, [id]);
    if (cur) this.events.emit({ type: "knowledge.updated", projectId: cur.project_id, data: { kind: "adr" } });
  }

  async formatAdrsPrompt(projectId: string): Promise<string> {
    const adrs = await this.listAdrs(projectId);
    if (!adrs.length) return "(No ADRs recorded yet)";
    return adrs
      .map(
        (a) =>
          `### ADR-${String(a.number).padStart(4, "0")}: ${a.title} [${a.status}]\n**Context:** ${a.contextMd}\n**Decision:** ${a.decisionMd}\n**Consequences:** ${a.consequencesMd}`,
      )
      .join("\n\n");
  }

  // --- Retrospectives ---
  async listRetros(projectId: string): Promise<Retrospective[]> {
    const rows = await this.db.query<Record<string, unknown>>(
      `select * from retrospectives where project_id = $1 order by created_at desc`,
      [projectId],
    );
    return rows.map(toRetro);
  }

  async createRetro(input: {
    projectId: string;
    taskId?: string | null;
    title: string;
    summary: string;
    findings: RetroFinding[];
    markdown: string;
    userId?: string | null;
  }): Promise<Retrospective> {
    const id = newId("rtr");
    await this.db.query(
      `insert into retrospectives (id, project_id, task_id, title, summary, findings, markdown, created_by)
       values ($1,$2,$3,$4,$5,$6,$7,$8)`,
      [id, input.projectId, input.taskId ?? null, input.title, input.summary, asJson(input.findings), input.markdown, input.userId ?? null],
    );
    const created = toRetro((await this.db.one<Record<string, unknown>>(`select * from retrospectives where id = $1`, [id]))!);
    this.events.emit({ type: "knowledge.updated", projectId: input.projectId, data: { kind: "retro" } });
    return created;
  }

  async getRetro(id: string): Promise<Retrospective> {
    const r = await this.db.one<Record<string, unknown>>(`select * from retrospectives where id = $1`, [id]);
    if (!r) throw notFound("Retrospective not found");
    return toRetro(r);
  }

  async deleteRetro(id: string): Promise<void> {
    const cur = await this.db.one<{ project_id: string }>(`select project_id from retrospectives where id = $1`, [id]);
    await this.db.query(`delete from retrospectives where id = $1`, [id]);
    if (cur) this.events.emit({ type: "knowledge.updated", projectId: cur.project_id, data: { kind: "retro" } });
  }
}

function toAdr(r: Record<string, unknown>): Adr {
  return {
    id: String(r.id),
    projectId: String(r.project_id),
    number: Number(r.number),
    title: String(r.title),
    status: r.status as AdrStatus,
    contextMd: String(r.context_md ?? ""),
    decisionMd: String(r.decision_md ?? ""),
    consequencesMd: String(r.consequences_md ?? ""),
    supersededBy: (r.superseded_by as string | null) ?? null,
    createdBy: (r.created_by as string | null) ?? null,
    createdAt: iso(r.created_at),
    updatedAt: iso(r.updated_at),
  };
}

function toRetro(r: Record<string, unknown>): Retrospective {
  return {
    id: String(r.id),
    projectId: String(r.project_id),
    taskId: (r.task_id as string | null) ?? null,
    title: String(r.title),
    summary: String(r.summary ?? ""),
    findings: json<RetroFinding[]>(r.findings, []),
    markdown: String(r.markdown ?? ""),
    createdBy: (r.created_by as string | null) ?? null,
    createdAt: iso(r.created_at),
    updatedAt: iso(r.updated_at),
  };
}
