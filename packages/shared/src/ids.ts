import { randomBytes } from "node:crypto";

const CROCKFORD = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";

/** Monotonic-ish ULID (26 chars, Crockford Base32, lexicographically sortable by time). */
export function newId(prefix?: string): string {
  let time = Date.now();
  let t = "";
  for (let i = 0; i < 10; i++) {
    t = CROCKFORD[time % 32] + t;
    time = Math.floor(time / 32);
  }
  const rand = randomBytes(10);
  let r = "";
  for (let i = 0; i < 16; i++) {
    const b = rand[i % 10]!;
    r += CROCKFORD[(b + i * 7) % 32];
  }
  const id = t + r;
  return prefix ? `${prefix}_${id}` : id;
}

export function randomToken(bytes = 32): string {
  return randomBytes(bytes).toString("base64url");
}
