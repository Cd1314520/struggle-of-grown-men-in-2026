// Account passwords are stored encrypted, so the databases and the copies made of them never hold them in
// the clear: AES-256-GCM, a fresh random 12-byte nonce for every value. The key is AUTO_APPLY_SECRET_KEY
// (32 bytes, as 64 hex characters or base64) when that is set; otherwise, on Windows, it lives outside data/
// in %APPDATA%\auto-apply\secret-key.dpapi, protected with DPAPI for the current Windows user, so a copy of
// data/ (or of that file) is useless on its own. A new key is made only when the caller says no stored value
// needs the old one; a key that is missing or cannot be read is an error, never replaced.
// docs/operations.md says how to back the key up.
import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { existsSync, linkSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";

export const ENCRYPTED_PREFIX = "enc1:";
const NONCE = 12;
const TAG = 16;
const KEY_ENV = "AUTO_APPLY_SECRET_KEY";

export const isEncrypted = (stored: string) => stored.startsWith(ENCRYPTED_PREFIX);

export const secretKeyPath = () => join(process.env["APPDATA"] ?? join(homedir(), "AppData", "Roaming"), "auto-apply", "secret-key.dpapi");
// Where an earlier version kept the key in plain base64; it is moved into the DPAPI file on first use.
// The data folder as src/config.ts names it, without loading the configuration (schema.ts uses this module).
const legacyKeyPath = () => join(process.env["AUTO_APPLY_DATA"] ?? join(resolve(import.meta.dir, ".."), "data"), "accounts.key");

function parseKey(text: string, source: string): Buffer {
  const t = text.trim();
  const key = /^[0-9a-f]{64}$/i.test(t) ? Buffer.from(t, "hex") : Buffer.from(t, "base64");
  if (key.length !== 32) throw new Error(`${source} does not hold a 32-byte key (64 hex characters or base64).`);
  return key;
}

// DPAPI through Windows PowerShell, CurrentUser scope. The data goes through stdin, never the command line.
function dpapi(op: "Protect" | "Unprotect", data: Buffer): Buffer {
  const script =
    "$ErrorActionPreference = 'Stop'; Add-Type -AssemblyName System.Security; " +
    "$in = [Convert]::FromBase64String([Console]::In.ReadToEnd().Trim()); " +
    `[Console]::Out.Write([Convert]::ToBase64String([Security.Cryptography.ProtectedData]::${op}($in, $null, [Security.Cryptography.DataProtectionScope]::CurrentUser)))`;
  const powershell = join(process.env["SystemRoot"] ?? "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  const result = Bun.spawnSync([powershell, "-NoProfile", "-NonInteractive", "-Command", script], {
    stdin: Buffer.from(data.toString("base64")),
    stdout: "pipe",
    stderr: "pipe",
  });
  if (result.exitCode !== 0) throw new Error(`DPAPI ${op} failed: ${result.stderr.toString().trim().split("\n")[0] ?? "unknown error"}`);
  return Buffer.from(result.stdout.toString().trim(), "base64");
}

function readProtected(path: string): Buffer {
  try {
    return parseKey(dpapi("Unprotect", readFileSync(path)).toString("hex"), path);
  } catch (error) {
    throw new Error(
      `Cannot read the account password key ${path}: ${error instanceof Error ? error.message : String(error)}. It opens only for the Windows user that made it, on that machine. No new key is made: restore the right file or set ${KEY_ENV} (docs/operations.md).`,
      { cause: error },
    );
  }
}

// Written under a name of its own, then linked into place: another process starting at the same moment
// either wins the link or reads the whole winning file, never a half-written one. The file read back wins.
function storeProtected(path: string, key: Buffer): Buffer {
  mkdirSync(dirname(path), { recursive: true });
  const draft = `${path}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  try {
    writeFileSync(draft, dpapi("Protect", key), { flag: "wx" });
    linkSync(draft, path);
  } catch (error) {
    if (!(error instanceof Error && "code" in error && error.code === "EEXIST")) throw error;
  } finally {
    rmSync(draft, { force: true });
  }
  return readProtected(path);
}

const cache = new Map<string, Buffer>();

// `create`: no stored value needs an existing key, so one may be made when there is none. As a function it
// is asked only when there is no key to read, and may throw to say why none may be made.
export function accountsKey(options: { create?: boolean | (() => boolean) } = {}): Buffer {
  const env = process.env[KEY_ENV];
  if (env) return parseKey(env, KEY_ENV);
  const legacy = legacyKeyPath();
  if (process.platform !== "win32")
    throw new Error(
      `No key for the account passwords: set ${KEY_ENV} (32 bytes as 64 hex characters or base64). Outside Windows there is no DPAPI, so no new key is made.${existsSync(legacy) ? ` ${legacy} holds the key an earlier version made: use its contents.` : ""}`,
    );
  const path = secretKeyPath();
  const known = cache.get(path);
  if (known) return known;
  let key: Buffer;
  if (existsSync(path)) {
    key = readProtected(path);
    if (existsSync(legacy)) {
      if (!parseKey(readFileSync(legacy, "utf8"), legacy).equals(key))
        throw new Error(
          `${legacy} and ${path} hold different keys. Keep the one the stored passwords were saved with and remove the other (docs/operations.md).`,
        );
      rmSync(legacy);
    }
  } else if (existsSync(legacy)) {
    const old = parseKey(readFileSync(legacy, "utf8"), legacy);
    key = storeProtected(path, old);
    if (!key.equals(old)) throw new Error(`${path} appeared with a different key while ${legacy} was being moved into it. Nothing was removed.`);
    rmSync(legacy);
  } else if (typeof options.create === "function" ? options.create() : options.create) {
    key = storeProtected(path, randomBytes(32));
  } else {
    throw new Error(
      `The account password key is missing: ${path} does not exist and ${KEY_ENV} is not set, but the database already holds encrypted passwords or Gmail tokens. No new key is made, since it could not read them: restore secret-key.dpapi or set ${KEY_ENV} to the original key (docs/operations.md).`,
    );
  }
  cache.set(path, key);
  return key;
}

export function encryptPassword(plain: string, key: Buffer = accountsKey()): string {
  const nonce = randomBytes(NONCE);
  const cipher = createCipheriv("aes-256-gcm", key, nonce);
  const body = Buffer.concat([cipher.update(plain, "utf8"), cipher.final()]);
  return ENCRYPTED_PREFIX + Buffer.concat([nonce, cipher.getAuthTag(), body]).toString("base64");
}

// A value stored before encryption is returned as it is. `domain` only names the row in the error; the error
// never carries the stored value.
export function decryptPassword(stored: string, domain: string, key?: Buffer): string {
  if (!isEncrypted(stored)) return stored;
  const raw = Buffer.from(stored.slice(ENCRYPTED_PREFIX.length), "base64");
  const k = key ?? accountsKey();
  try {
    if (raw.length < NONCE + TAG) throw new Error("too short");
    const decipher = createDecipheriv("aes-256-gcm", k, raw.subarray(0, NONCE));
    decipher.setAuthTag(raw.subarray(NONCE, NONCE + TAG));
    return Buffer.concat([decipher.update(raw.subarray(NONCE + TAG)), decipher.final()]).toString("utf8");
  } catch {
    throw new Error(
      `Cannot decrypt the stored password for ${domain}: the key (${KEY_ENV} or %APPDATA%\\auto-apply\\secret-key.dpapi) is not the one it was saved with, or the value is damaged. Restore the original key (docs/operations.md).`,
    );
  }
}
