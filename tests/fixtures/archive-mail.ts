import assert from "node:assert/strict";
import { mock } from "bun:test";

assert(process.env["AUTO_APPLY_DATA"], "isolated data dir required");
const archived: string[] = [];
await mock.module("../../src/gmail", () => ({
  gmailStatus: () => ({ connected: true, address: "me@example.com" }),
  applicationMailbox: () => "me@example.com",
  read: (id: string) => Promise.resolve({ id, subject: "Your code" }),
  archive: (id: string) => {
    if (id === "bad") return Promise.reject(new Error("gone"));
    archived.push(id);
    return Promise.resolve();
  },
}));
const { db } = await import("../../src/db");
const { archiveMail, gmailTools } = await import("../../src/worker-tools");

const opened = new Set<string>();
const read = gmailTools(id => opened.add(id))["gmail_read"];
assert(read);
await read.handler({ id: "code-1" });
await read.handler({ id: "bad" });
assert.deepEqual([...opened], ["code-1", "bad"]);

await archiveMail(opened, 7, "fill");
assert.deepEqual(archived, ["code-1"]);
const events = db.query("SELECT kind, message FROM events WHERE job_id = 7 ORDER BY id").all() as { kind: string; message: string }[];
assert.deepEqual(
  events.map(e => e.kind),
  ["error", "mail"],
);
assert.match(events[1]?.message ?? "", /Archived 1 application email$/);
