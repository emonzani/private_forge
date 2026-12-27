import { mkdirSync, readdirSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { logger } from "@pforge/shared";

/**
 * Unified PostgreSQL / embedded PGlite database driver.
 * Queries use standard $1..$n parameters.
 */
export interface Db {
  query<T = Record<string, unknown>>(text: string, params?: unknown[]): Promise<T[]>;
  one<T = Record<string, unknown>>(text: string, params?: unknown[]): Promise<T | undefined>;
  tx<T>(fn: (db: Db) => Promise<T>): Promise<T>;
  close(): Promise<void>;
  readonly driver: "postgres" | "pglite";
}

type RawQuery = (text: string, params: unknown[]) => Promise<Record<string, unknown>[]>;

function wrap(driver: Db["driver"], raw: RawQuery, tx: Db["tx"], close: () => Promise<void>): Db {
  return {
    driver,
    query: async <T>(text: string, params: unknown[] = []) => (await raw(text, params.map(param))) as T[],
    one: async <T>(text: string, params: unknown[] = []) => ((await raw(text, params.map(param))) as T[])[0],
    tx,
    close,
  };
}

/** PostgreSQL rejects NUL characters in text, and lone surrogates (a sliced emoji) in jsonb: replace them before they fail the query. */
function storable(text: string): string {
  return text.replaceAll("\0", "").replace(/\p{Surrogate}/gu, "?");
}

function storableJson(v: unknown): string {
  return JSON.stringify(v, (_key, x: unknown) => (typeof x === "string" ? storable(x) : x));
}

function param(v: unknown): unknown {
  if (v === undefined) return null;
  if (v instanceof Date) return v.toISOString();
  if (typeof v === "string") return storable(v);
  if (v && typeof v === "object" && !Array.isArray(v)) return storableJson(v);
  if (Array.isArray(v)) {
    if (v.some((x) => x && typeof x === "object")) return storableJson(v);
    return pgArray(v);
  }
  return v;
}

export function pgArray(values: unknown[]): string {
  return "{" + values.map((x) => (x == null ? "NULL" : `"${storable(String(x)).replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`)).join(",") + "}";
}

export function asJson(v: unknown): string {
  return storableJson(v ?? null);
}

export async function connect(url: string): Promise<Db> {
  if (url.startsWith("pglite://") || url === "memory://") {
    const { PGlite } = await import("@electric-sql/pglite");
    let pg: InstanceType<typeof PGlite>;
    if (url === "memory://" || url === "pglite://memory") {
      pg = new PGlite();
    } else {
      const dir = resolve(url.slice("pglite://".length));
      mkdirSync(dir, { recursive: true });
      pg = new PGlite(dir);
    }
    await pg.waitReady;
    const raw = (q: { query: typeof pg.query }): RawQuery => async (text, params) =>
      (await q.query(text, params)).rows as Record<string, unknown>[];
    const make = (q: { query: typeof pg.query }, inTx: boolean): Db =>
      wrap(
        "pglite",
        raw(q),
        inTx ? (fn) => fn(make(q, true)) : (fn) => pg.transaction((t) => fn(make(t as unknown as { query: typeof pg.query }, true))),
        async () => {
          if (!inTx) await pg.close();
        },
      );
    return make(pg, false);
  }
  const postgres = (await import("postgres")).default;
  const sql = postgres(url, { max: 10, onnotice: () => {}, types: { bigint: postgres.BigInt } });
  type Q = { unsafe: (t: string, p: unknown[]) => Promise<unknown> };
  const make = (q: Q, inTx: boolean): Db =>
    wrap(
      "postgres",
      async (text, params) => [...((await q.unsafe(text, params as never[])) as Record<string, unknown>[])],
      inTx
        ? (fn) => fn(make(q, true))
        : (fn) => sql.begin((t) => fn(make(t as unknown as Q, true))) as Promise<never>,
      async () => {
        if (!inTx) await sql.end({ timeout: 5 });
      },
    );
  return make(sql as unknown as Q, false);
}

const log = logger("db");

export async function migrate(db: Db, dir = resolve(import.meta.dirname, "../migrations")): Promise<string[]> {
  await db.query(`create table if not exists schema_migrations (name text primary key, applied_at timestamptz not null default now())`);
  const done = new Set((await db.query<{ name: string }>(`select name from schema_migrations`)).map((r) => r.name));
  const applied: string[] = [];
  for (const file of readdirSync(dir).filter((f) => f.endsWith(".sql")).sort()) {
    if (done.has(file)) continue;
    const text = readFileSync(resolve(dir, file), "utf8");
    await db.tx(async (tx) => {
      for (const stmt of splitSql(text)) await tx.query(stmt);
      await tx.query(`insert into schema_migrations (name) values ($1)`, [file]);
    });
    log.info("migration applied", { file });
    applied.push(file);
  }
  return applied;
}

export function splitSql(text: string): string[] {
  const out: string[] = [];
  let cur = "";
  let i = 0;
  let dollar: string | null = null;
  let quote = false;
  while (i < text.length) {
    const ch = text[i]!;
    if (dollar) {
      if (text.startsWith(dollar, i)) {
        cur += dollar;
        i += dollar.length;
        dollar = null;
        continue;
      }
    } else if (quote) {
      if (ch === "'" && text[i + 1] === "'") {
        cur += "''";
        i += 2;
        continue;
      }
      if (ch === "'") quote = false;
    } else if (ch === "-" && text[i + 1] === "-") {
      const nl = text.indexOf("\n", i);
      i = nl < 0 ? text.length : nl;
      continue;
    } else if (ch === "'") quote = true;
    else if (ch === "$") {
      const m = /^\$[a-zA-Z_]*\$/.exec(text.slice(i));
      if (m) {
        dollar = m[0];
        cur += dollar;
        i += dollar.length;
        continue;
      }
    } else if (ch === ";") {
      if (cur.trim()) out.push(cur.trim());
      cur = "";
      i++;
      continue;
    }
    cur += ch;
    i++;
  }
  if (cur.trim()) out.push(cur.trim());
  return out;
}

export function iso(v: unknown): string {
  return v instanceof Date ? v.toISOString() : String(v);
}

export function isoOrNull(v: unknown): string | null {
  return v == null ? null : iso(v);
}

export function json<T>(v: unknown, fallback: T): T {
  if (v == null) return fallback;
  if (typeof v === "string") {
    try {
      return JSON.parse(v) as T;
    } catch {
      return fallback;
    }
  }
  return v as T;
}
