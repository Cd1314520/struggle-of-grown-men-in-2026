// Account passwords are stored encrypted, so the databases and the copies made of them never hold them in
// the clear: AES-256-GCM, a fresh random 12-byte nonce for every value. The key is ACCOUNTS_KEY (32 bytes,
// as 64 hex characters or base64) or else data/accounts.key, made on first use and readable only by its
// owner. Without the key the stored passwords cannot be recovered: docs/operations.md says how to keep it.
import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { existsSync, linkSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { userInfo } from "node:os";
import { join, resolve } from "node:path";

const PREFIX = "enc1:";
const NONCE = 12;
const TAG = 16;

export const isEncrypted = (stored: string) => stored.startsWith(PREFIX);

// The data folder as src/config.ts names it, without loading the configuration (schema.ts uses this module).
export const accountsKeyPath = () => join(process.env["AUTO_APPLY_DATA"] ?? join(resolve(import.meta.dir, ".."), "data"), "accounts.key");

function parseKey(text: string, source: string): Buffer {
  const t = text.trim();
  const key = /^[0-9a-f]{64}$/i.test(t) ? Buffer.from(t, "hex") : Buffer.from(t, "base64");
  if (key.length !== 32) throw new Error(`${source} does not hold a 32-byte key (64 hex characters or base64).`);
  return key;
}

// Windows ignores the file mode: take the inherited permissions away and give the current user alone access.
function restrictToOwner(path: string) {
  if (process.platform !== "win32") return;
  const icacls = join(process.env["SystemRoot"] ?? "C:\\Windows", "System32", "icacls.exe");
  const result = Bun.spawnSync([icacls, path, "/inheritance:r", "/grant:r", `${userInfo().username}:F`], { stdout: "ignore", stderr: "pipe" });
  if (result.exitCode !== 0) throw new Error(`icacls could not limit ${path} to the current user: ${result.stderr.toString().trim()}`);
}

export function accountsKey(): Buffer {
  const env = process.env["ACCOUNTS_KEY"];
  if (env) return parseKey(env, "ACCOUNTS_KEY");
  const path = accountsKeyPath();
  if (!existsSync(path)) {
    // Written and locked down under a name of its own, then linked into place: another process starting at the
    // same moment either wins the link or reads the whole winning key, never a half-written or still open file.
    mkdirSync(join(path, ".."), { recursive: true });
    const draft = `${path}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
    try {
      writeFileSync(draft, randomBytes(32).toString("base64") + "\n", { flag: "wx", mode: 0o600 });
      restrictToOwner(draft);
      linkSync(draft, path);
    } catch (error) {
      if (!(error instanceof Error && "code" in error && error.code === "EEXIST")) throw error;
    } finally {
      rmSync(draft, { force: true });
    }
  }
  return parseKey(readFileSync(path, "utf8"), path);
}

export function encryptPassword(plain: string, key: Buffer = accountsKey()): string {
  const nonce = randomBytes(NONCE);
  const cipher = createCipheriv("aes-256-gcm", key, nonce);
  const body = Buffer.concat([cipher.update(plain, "utf8"), cipher.final()]);
  return PREFIX + Buffer.concat([nonce, cipher.getAuthTag(), body]).toString("base64");
}

// `domain` only names the row in the error; the error never carries the stored value.
export function decryptPassword(stored: string, domain: string, key: Buffer = accountsKey()): string {
  if (!isEncrypted(stored)) throw new Error(`The stored password for ${domain} is not encrypted. Start the app (or run \`bun run migrate\`) to encrypt it.`);
  const raw = Buffer.from(stored.slice(PREFIX.length), "base64");
  try {
    if (raw.length < NONCE + TAG) throw new Error("too short");
    const decipher = createDecipheriv("aes-256-gcm", key, raw.subarray(0, NONCE));
    decipher.setAuthTag(raw.subarray(NONCE, NONCE + TAG));
    return Buffer.concat([decipher.update(raw.subarray(NONCE + TAG)), decipher.final()]).toString("utf8");
  } catch {
    throw new Error(
      `Cannot decrypt the stored password for ${domain}: the key (ACCOUNTS_KEY or data/accounts.key) is not the one it was saved with, or the value is damaged. Restore the original key (docs/operations.md).`,
    );
  }
}
