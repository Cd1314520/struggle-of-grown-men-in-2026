import assert from "node:assert/strict";
import { mock } from "bun:test";

assert(process.env["AUTO_APPLY_DATA"], "isolated data dir required");
const archived: string[] = [];
await mock.module("../../src/gmail", () => ({
  gmailStatus: () => ({ connected: true, address: "me@example.com" }),
  applicationMailbox: () => "me@example.com",
  read: (id: string) => Promise.resolve({ id, subject: "Your code" }),
  searchPage: () => Promise.resolve({ messages: [{ id: "code-2", receivedMs: Date.now() }], next: null }),
  markRead: () => Promise.resolve(),
  archive: (id: string) => {
    if (id === "bad") return Promise.reject(new Error("gone"));
    archived.push(id);
    return Promise.resolve();
  },
}));
const { db } = await import("../../src/db");
const { archiveMail, gmailTools } = await import("../../src/worker-tools");

const opened = new Set<string>();
const tools = gmailTools({ onRead: message => opened.add(message.id) });
const read = tools["gmail_read"];
const wait = tools["wait_for_email_code"];
assert(read && wait);
await read.handler({ id: "code-1" });
await read.handler({ id: "bad" });
// A code fetched by wait_for_email_code is opened mail too, archived with the rest.
assert.match(await wait.handler({ query: "from:ats.example", since_ms: 0, timeout_seconds: 5 }), /"found": true/);
assert.deepEqual([...opened], ["code-1", "bad", "code-2"]);

await archiveMail(opened, 7, "fill");
assert.deepEqual(archived, ["code-1", "code-2"]);
const events = db.query("SELECT kind, message FROM events WHERE job_id = 7 ORDER BY id").all() as { kind: string; message: string }[];
assert.deepEqual(
  events.map(e => e.kind),
  ["error", "mail"],
);
assert.match(events[1]?.message ?? "", /Archived 2 application emails$/);
