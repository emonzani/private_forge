import { createCipheriv, createDecipheriv, createHash, randomBytes, scryptSync, timingSafeEqual } from "node:crypto";

/** AES-256-GCM box for secrets stored in the database (HiveVault keys, LLM API keys, git tokens). */
export class SecretBox {
  private key: Buffer;

  constructor(masterKey: string) {
    if (masterKey) {
      const raw = Buffer.from(masterKey, "base64");
      this.key = raw.length === 32 ? raw : createHash("sha256").update(masterKey).digest();
    } else {
      this.key = createHash("sha256").update("private-forge-dev-master-key").digest();
    }
  }

  seal(plain: string): string {
    const iv = randomBytes(12);
    const c = createCipheriv("aes-256-gcm", this.key, iv);
    const data = Buffer.concat([c.update(plain, "utf8"), c.final()]);
    return `v1:${iv.toString("base64")}:${c.getAuthTag().toString("base64")}:${data.toString("base64")}`;
  }

  open(sealed: string): string {
    const [v, iv, tag, data] = sealed.split(":");
    if (v !== "v1" || !iv || !tag || !data) throw new Error("Invalid sealed secret");
    const d = createDecipheriv("aes-256-gcm", this.key, Buffer.from(iv, "base64"));
    d.setAuthTag(Buffer.from(tag, "base64"));
    return Buffer.concat([d.update(Buffer.from(data, "base64")), d.final()]).toString("utf8");
  }
}

/** Password hash with scrypt: "scrypt$N$r$p$salt$hash". */
export function hashPassword(password: string): string {
  const salt = randomBytes(16);
  const hash = scryptSync(password, salt, 32, { N: 16384, r: 8, p: 1 });
  return `scrypt$16384$8$1$${salt.toString("base64")}$${hash.toString("base64")}`;
}

export function verifyPassword(password: string, stored: string): boolean {
  try {
    const [alg, n, r, p, salt, hash] = stored.split("$");
    if (alg !== "scrypt" || !salt || !hash) return false;
    const N = Number(n);
    const R = Number(r);
    const P = Number(p);
    if (!Number.isFinite(N) || !Number.isFinite(R) || !Number.isFinite(P) || N < 1 || R < 1 || P < 1) return false;
    const expected = Buffer.from(hash, "base64");
    if (expected.length === 0) return false;
    const got = scryptSync(password, Buffer.from(salt, "base64"), expected.length, { N, r: R, p: P });
    return got.length === expected.length && timingSafeEqual(expected, got);
  } catch {
    return false;
  }
}

export function sha256(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}
