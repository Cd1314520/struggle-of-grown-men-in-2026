#!/usr/bin/env bun
import { createHash, randomUUID } from "node:crypto";
import { closeSync, constants, fstatSync, fsyncSync, linkSync, lstatSync, openSync, readdirSync, unlinkSync } from "node:fs";
import type { BigIntStats } from "node:fs";
import { open } from "node:fs/promises";
import type { FileHandle } from "node:fs/promises";
import { join, resolve } from "node:path";
import { Readable, Writable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { parseArgs } from "node:util";
import { constants as zlib, createGunzip, createGzip } from "node:zlib";

const CHUNK_SIZE = 64 * 1024;
const WEEK_MS = 7 * 24 * 60 * 60 * 1000;
const BACKUP_NAME = /^app\.db\.v(0|[1-9]\d*)\.bak$/;
const READ_FILE = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;
const NEW_FILE = constants.O_RDWR | constants.O_CREAT | constants.O_EXCL;
const lstat = (path: string) => lstatSync(path, { bigint: true, throwIfNoEntry: false });
const fstat = (fd: number) => fstatSync(fd, { bigint: true });
const message = (error: unknown) => (error instanceof Error ? error.message : String(error));

function sameInode(current: BigIntStats | undefined, expected: BigIntStats) {
  return current?.dev === expected.dev && current.ino === expected.ino;
}

function sameFile(current: BigIntStats | undefined, expected: BigIntStats, relinked = false) {
  return (
    current?.isFile() &&
    sameInode(current, expected) &&
    current.size === expected.size &&
    current.mode === expected.mode &&
    current.nlink === expected.nlink &&
    current.mtimeNs === expected.mtimeNs &&
    (relinked || current.ctimeNs === expected.ctimeNs)
  );
}

async function* fileChunks(file: FileHandle, maxBytes: bigint) {
  for (let position = 0; BigInt(position) < maxBytes;) {
    const buffer = Buffer.allocUnsafe(CHUNK_SIZE);
    const remaining = maxBytes - BigInt(position);
    const length = Number(remaining > BigInt(buffer.length) ? BigInt(buffer.length) : remaining);
    const { bytesRead } = await file.read(buffer, 0, length, position);
    if (bytesRead === 0) return;
    position += bytesRead;
    yield buffer.subarray(0, bytesRead);
  }
}

async function writeFully(file: FileHandle, chunk: Buffer) {
  let written = 0;
  while (written < chunk.length) {
    const result = await file.write(chunk, written, chunk.length - written, null);
    if (result.bytesWritten === 0) throw new Error("could not write compressed backup");
    written += result.bytesWritten;
  }
}

async function hashFile(file: FileHandle, size: bigint, gunzip = false) {
  const hash = createHash("sha256");
  let bytes = 0n;
  const sink = new Writable({
    write(chunk: Buffer, _encoding, callback) {
      bytes += BigInt(chunk.length);
      if (bytes > size) callback(new Error("verification failed: more bytes than the backup"));
      else {
        hash.update(chunk);
        callback();
      }
    },
  });
  const read = Readable.from(fileChunks(file, size), { objectMode: false });
  if (gunzip) await pipeline(read, createGunzip(), sink);
  else await pipeline(read, sink);
  if (bytes !== size) throw new Error("verification failed: fewer bytes than the backup");
  return hash.digest("hex");
}

async function compress(source: FileHandle, archive: FileHandle, size: bigint) {
  const hash = createHash("sha256");
  const sink = new Writable({
    write(chunk: Buffer, _encoding, callback) {
      void writeFully(archive, chunk).then(
        () => {
          callback();
        },
        (error: unknown) => {
          callback(error instanceof Error ? error : new Error(String(error)));
        },
      );
    },
  });
  await pipeline(
    Readable.from(fileChunks(source, size), { objectMode: false }),
    async function* (chunks: AsyncIterable<Buffer>) {
      for await (const chunk of chunks) {
        hash.update(chunk);
        yield chunk;
      }
    },
    createGzip({ level: zlib.Z_BEST_SPEED }),
    sink,
  );
  return hash.digest("hex");
}

async function archiveBackup(data: string, dirFd: number, name: string, before: BigIntStats) {
  const path = join(data, name);
  const destination = `${path}.gz`;
  const existing = lstat(destination);
  if (existing && !existing.isFile()) return `Skipped ${name}: archive is not a regular file`;
  if (before.nlink !== 1n) return `Skipped ${name}: backup has other hard links`;

  const source = await open(path, READ_FILE);
  try {
    if (!sameFile(fstat(source.fd), before)) throw new Error("backup changed before it could be read");

    let staging = existing ? undefined : `${destination}.${randomUUID()}.tmp`;
    const archive = await open(staging ?? destination, staging ? NEW_FILE : READ_FILE, 0o600);
    let opened: BigIntStats | undefined;
    try {
      opened = fstat(archive.fd);
      if (existing && !sameFile(opened, existing)) throw new Error("archive changed before it could be read");
      const expected = staging ? await compress(source, archive, before.size) : await hashFile(source, before.size);
      const compressed = fstat(archive.fd);
      if (existing && !sameFile(compressed, existing)) throw new Error("archive changed while being read");
      if (compressed.size >= before.size) return `Skipped ${name}: gzip would not save space`;
      let actual: string;
      try {
        actual = await hashFile(archive, before.size, true);
      } catch (error) {
        throw new Error(`verification failed: ${message(error)}`, { cause: error });
      }
      if (actual !== expected) throw new Error("verification failed: archive does not match backup");

      syncOrSkip(archive.fd);
      const synced = fstat(archive.fd);
      if (!sameFile(synced, compressed)) throw new Error("archive changed during verification");
      if (synced.blocks >= before.blocks) return `Skipped ${name}: gzip would not save disk blocks`;

      const isNew = staging !== undefined;
      if (staging) {
        if (!sameFile(lstat(staging), synced)) throw new Error("staged archive changed before installation");
        linkSync(staging, destination); // Atomic, with no overwrite even if another run got here first.
        unlinkSync(staging);
        staging = undefined;
      }
      const installed = fstat(archive.fd);
      // Linking and unlinking our stage changes ctime, but not the archive data or final link count.
      if (!sameFile(installed, synced, isNew) || !sameInode(lstat(data), fstat(dirFd))) throw new Error("archive or data directory changed");
      syncOrSkip(dirFd); // The archive and its name must both survive a crash before we remove the source.
      if (!sameFile(lstat(destination), installed) || !sameFile(fstat(source.fd), before) || !sameFile(lstat(path), before))
        throw new Error("backup or archive changed before removal");
      unlinkSync(path);
      syncOrSkip(dirFd);
      return `Archived ${name} as ${name}.gz${isNew ? "" : " (verified existing archive)"}`;
    } finally {
      try {
        if (staging && opened && sameInode(lstat(staging), opened)) unlinkSync(staging);
      } finally {
        await archive.close();
      }
    }
  } finally {
    await source.close();
  }
}

// Windows refuses fsync (EPERM) on a directory handle and on a file opened read-only (an existing archive);
// NTFS journals the link and unlink itself, so there it is skipped.
function syncOrSkip(fd: number) {
  try {
    fsyncSync(fd);
  } catch (error) {
    if (process.platform !== "win32" || (error as NodeJS.ErrnoException).code !== "EPERM") throw error;
  }
}

async function main() {
  const { values } = parseArgs({
    options: { apply: { type: "boolean" }, "dry-run": { type: "boolean" }, data: { type: "string" }, help: { type: "boolean", short: "h" } },
  });
  if (values.help) {
    console.log("Usage: bun scripts/cleanup-disk.ts [--dry-run | --apply] [--data <dir>]");
    console.log("Defaults: dry-run; AUTO_APPLY_DATA or the repository's data/ directory.");
    return;
  }
  if (values.apply && values["dry-run"]) throw new Error("Use either --dry-run or --apply, not both");
  const data = resolve(values.data ?? process.env["AUTO_APPLY_DATA"] ?? join(import.meta.dir, "..", "data"));
  const dirFd = openSync(data, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try {
    const backups = readdirSync(data, { withFileTypes: true }).flatMap(entry => {
      const match = BACKUP_NAME.exec(entry.name);
      const version = match?.[1];
      return entry.isFile() && match?.[0] === entry.name && version !== undefined ? [{ name: entry.name, version: BigInt(version) }] : [];
    });
    backups.sort((a, b) => (a.version > b.version ? -1 : a.version < b.version ? 1 : 0));
    const cutoff = BigInt(Date.now() - WEEK_MS) * 1_000_000n;
    for (const { name } of backups.slice(2)) {
      try {
        const before = lstat(join(data, name));
        if (!before?.isFile() || before.mtimeNs >= cutoff) continue;
        console.log(values.apply ? await archiveBackup(data, dirFd, name, before) : `Would consider ${name} for gzip compression`);
      } catch (error) {
        console.error(`${name}: ${message(error)}`);
        process.exitCode = 1;
      }
    }
  } finally {
    closeSync(dirFd);
  }
}

if (import.meta.main) {
  try {
    await main();
  } catch (error) {
    console.error(message(error));
    process.exitCode = 1;
  }
}
