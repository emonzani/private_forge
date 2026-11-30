import { type Db, iso } from "@pforge/db";
import {
  badRequest,
  conflict,
  forbidden,
  hashPassword,
  Mutex,
  newId,
  notFound,
  randomToken,
  sha256,
  unauthorized,
  verifyPassword,
} from "@pforge/shared";

export type GlobalRole = "admin" | "member";
export type ProjectRole = "viewer" | "contributor" | "maintainer" | "owner";

const DUMMY_PASSWORD_HASH = hashPassword("pforge-timing-equalizer");

const ROLE_RANK: Record<ProjectRole, number> = {
  viewer: 1,
  contributor: 2,
  maintainer: 3,
  owner: 4,
};

export interface User {
  id: string;
  username: string;
  displayName: string;
  role: GlobalRole;
  active: boolean;
  createdAt: string;
}

export interface SessionInfo {
  sessionId: string;
  csrfToken: string;
  expiresAt: string;
  user: User;
}

interface UserRow {
  id: string;
  username: string;
  display_name: string;
  password_hash: string;
  role: GlobalRole;
  active: boolean;
  created_at: unknown;
}

function toUser(r: UserRow): User {
  return {
    id: r.id,
    username: r.username,
    displayName: r.display_name,
    role: r.role,
    active: r.active,
    createdAt: iso(r.created_at),
  };
}

export class AuthService {
  private loginFailures = new Map<string, { count: number; until: number }>();
  private setupLock = new Mutex();

  constructor(private db: Db) {}

  async needsSetup(): Promise<boolean> {
    const row = await this.db.one<{ c: string }>(`select count(*)::text as c from users`);
    return Number(row?.c ?? 0) === 0;
  }

  async setupFirstAdmin(input: { username: string; displayName: string; password: string }): Promise<User> {
    return this.setupLock.run(async () => {
      if (!(await this.needsSetup())) throw conflict("Initial admin already exists");
      return this.createUser({ ...input, role: "admin" });
    });
  }

  async createUser(input: { username: string; displayName: string; password: string; role?: GlobalRole }): Promise<User> {
    const username = String(input.username ?? "").trim().toLowerCase();
    if (!/^[a-z0-9._-]{3,32}$/.test(username)) {
      throw badRequest("Username must be 3-32 characters (a-z, 0-9, ., _, -)");
    }
    if (!input.password || input.password.length < 8) {
      throw badRequest("Password must be at least 8 characters");
    }
    const existing = await this.db.one(`select id from users where username = $1`, [username]);
    if (existing) throw conflict(`User "${username}" already exists`);

    const id = newId("usr");
    const hash = hashPassword(input.password);
    const role: GlobalRole = input.role ?? "member";
    await this.db.query(
      `insert into users (id, username, display_name, password_hash, role) values ($1, $2, $3, $4, $5)`,
      [id, username, String(input.displayName ?? "").trim() || username, hash, role],
    );
    const row = await this.db.one<UserRow>(`select * from users where id = $1`, [id]);
    return toUser(row!);
  }

  async listUsers(): Promise<User[]> {
    const rows = await this.db.query<UserRow>(`select * from users order by created_at asc`);
    return rows.map(toUser);
  }

  async updateUser(
    id: string,
    patch: Partial<{ displayName: string; role: GlobalRole; active: boolean; password: string }>,
  ): Promise<User> {
    const cur = await this.db.one<UserRow>(`select * from users where id = $1`, [id]);
    if (!cur) throw notFound("User not found");

    const nextRole = patch.role ?? cur.role;
    const nextActive = patch.active ?? cur.active;
    if (cur.role === "admin" && (nextRole !== "admin" || !nextActive)) {
      const admins = await this.db.one<{ c: string }>(
        `select count(*)::text as c from users where role = 'admin' and active = true and id <> $1`,
        [id],
      );
      if (Number(admins?.c ?? 0) === 0) throw badRequest("Cannot demote or disable the last active admin");
    }

    const nextHash = patch.password
      ? patch.password.length >= 8
        ? hashPassword(patch.password)
        : (() => {
            throw badRequest("Password must be at least 8 characters");
          })()
      : cur.password_hash;

    await this.db.query(
      `update users set display_name = $2, role = $3, active = $4, password_hash = $5, updated_at = now() where id = $1`,
      [id, patch.displayName?.trim() || cur.display_name, nextRole, nextActive, nextHash],
    );
    if (patch.password || !nextActive) {
      await this.db.query(`delete from sessions where user_id = $1`, [id]);
    }
    return toUser((await this.db.one<UserRow>(`select * from users where id = $1`, [id]))!);
  }

  async deleteUser(id: string, actorId: string): Promise<void> {
    if (id === actorId) throw badRequest("You cannot delete your own account");
    const cur = await this.db.one<UserRow>(`select * from users where id = $1`, [id]);
    if (!cur) throw notFound("User not found");
    if (cur.role === "admin" && cur.active) {
      const admins = await this.db.one<{ c: string }>(
        `select count(*)::text as c from users where role = 'admin' and active = true and id <> $1`,
        [id],
      );
      if (Number(admins?.c ?? 0) === 0) throw badRequest("Cannot delete the last active admin");
    }
    await this.db.query(`delete from users where id = $1`, [id]);
  }

  async login(username: string, password: string): Promise<SessionInfo> {
    const key = username.trim().toLowerCase();
    const now = Date.now();
    const fail = this.loginFailures.get(key);
    if (fail && fail.until > now) {
      throw unauthorized("Too many failed attempts; try again shortly");
    }

    const row = await this.db.one<UserRow>(`select * from users where username = $1`, [key]);
    // Always run scrypt, even for unknown users, so response time does not reveal which usernames exist.
    const passwordOk = verifyPassword(password, row?.password_hash ?? DUMMY_PASSWORD_HASH);
    if (!row || !row.active || !passwordOk) {
      const prevCount = fail && (fail.until === 0 || fail.until > now) ? fail.count : 0;
      const count = prevCount + 1;
      const lockout = count >= 5 ? now + 60_000 : 0;
      if (this.loginFailures.size > 2000) {
        for (const [k, v] of this.loginFailures) {
          if (v.until <= now) this.loginFailures.delete(k);
        }
      }
      this.loginFailures.set(key, { count, until: lockout });
      throw unauthorized("Invalid username or password");
    }

    this.loginFailures.delete(key);
    const sessionId = randomToken(32);
    const csrfToken = randomToken(24);
    const expiresAt = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000).toISOString();
    await this.db.query(
      `insert into sessions (id, user_id, csrf_token, expires_at) values ($1, $2, $3, $4)`,
      [sessionId, row.id, csrfToken, expiresAt],
    );
    return { sessionId, csrfToken, expiresAt, user: toUser(row) };
  }

  async getSession(sessionId: string): Promise<SessionInfo | null> {
    const row = await this.db.one<UserRow & { session_id: string; csrf_token: string; expires_at: unknown }>(
      `select u.*, s.id as session_id, s.csrf_token, s.expires_at
       from sessions s join users u on u.id = s.user_id
       where s.id = $1 and s.expires_at > now() and u.active = true`,
      [sessionId],
    );
    if (!row) return null;
    return {
      sessionId: row.session_id,
      csrfToken: row.csrf_token,
      expiresAt: iso(row.expires_at),
      user: toUser(row),
    };
  }

  async logout(sessionId: string): Promise<void> {
    await this.db.query(`delete from sessions where id = $1`, [sessionId]);
  }

  async createApiKey(userId: string, name: string, scopes: string[] = ["*"]): Promise<{ id: string; rawKey: string }> {
    const id = newId("key");
    const rawKey = `pforge_${randomToken(28)}`;
    await this.db.query(
      `insert into api_keys (id, user_id, name, key_hash, scopes) values ($1, $2, $3, $4, $5)`,
      [id, userId, name.trim() || "API Key", sha256(rawKey), scopes],
    );
    return { id, rawKey };
  }

  async authenticateApiKey(rawKey: string): Promise<User | null> {
    const row = await this.db.one<UserRow & { key_id: string }>(
      `select u.*, k.id as key_id from api_keys k join users u on u.id = k.user_id
       where k.key_hash = $1 and u.active = true`,
      [sha256(rawKey)],
    );
    if (!row) return null;
    await this.db.query(`update api_keys set last_used_at = now() where id = $1`, [row.key_id]);
    return toUser(row);
  }

  async getProjectRole(user: User, projectId: string): Promise<ProjectRole | null> {
    if (user.role === "admin") return "owner";
    const row = await this.db.one<{ role: ProjectRole }>(
      `select role from project_members where project_id = $1 and user_id = $2`,
      [projectId, user.id],
    );
    return row?.role ?? null;
  }

  async requireProjectRole(user: User, projectId: string, minRole: ProjectRole): Promise<ProjectRole> {
    const role = await this.getProjectRole(user, projectId);
    if (!role || ROLE_RANK[role] < ROLE_RANK[minRole]) {
      throw forbidden(`Project access requires at least "${minRole}" role`);
    }
    return role;
  }

  async accessibleProjectIds(user: User): Promise<Set<string> | "all"> {
    if (user.role === "admin") return "all";
    const rows = await this.db.query<{ project_id: string }>(
      `select project_id from project_members where user_id = $1`,
      [user.id],
    );
    return new Set(rows.map((r) => r.project_id));
  }
}
