import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { Database } from "bun:sqlite";
import { config } from "../src/config";
import { GmailSendError } from "../src/gmail";
import { outreachStore, type Person } from "../src/leads";
import { checkBounces, nextToSend, sendingHours, sendNext, type SendClaim, type SendDeps, type SentRecord } from "../src/outreach-send";
import { migrate } from "../src/schema";

const open: Database[] = [];
const store = () => {
  const db = new Database(":memory:");
  migrate(db);
  open.push(db);
  return outreachStore(db);
};
const saved = config.outreach;
beforeEach(() => {
  config.outreach = { ...saved, autoSend: true, perDay: 20, followUpDays: 5, guessedPerDay: 0 };
});
afterEach(() => {
  for (const db of open.splice(0)) db.close();
  if (saved) config.outreach = saved;
  else delete config.outreach;
});

// A Wednesday, noon in Chicago.
const NOW = new Date("2026-11-18T18:00:00Z");
const DAY = "2026-11-18";
let n = 0;
function seed(s: ReturnType<typeof store>, source: Person["email_source"] = "public") {
  const lead = s.addLead({
    kind: "seed",
    company: `Acme ${++n}`,
    domain: "acme.com",
    source_url: `https://news.example.com/${n}`,
    source_title: "",
    posted_at: "2026-11-17T15:00:00Z",
    likes: null,
    what_they_do: "Chargers",
    why_fit: "Power",
    score: 80,
  });
  if (!lead) throw new Error("no lead");
  const person = s.addPerson({
    lead_id: lead.id,
    name: "Sam Lee",
    role: "CEO",
    profile_url: null,
    email: `sam${n}@acme.com`,
    email_source: source,
    email_confidence: source === "guess" ? "low" : "high",
    subject: "Summer 2027 internship",
    body: "Hi Sam,\nshort.\nChris",
    drafted_on: DAY,
  });
  if (!person) throw new Error("no person");
  return person;
}

function deps(send: SendDeps["send"], bouncing: ReadonlySet<string> = new Set()) {
  const sent = new Map<number, SentRecord>();
  const refused = new Set<number>();
  const bounced = new Map<number, string>();
  const claims = new Map<number, SendClaim>();
  const calls: Parameters<SendDeps["send"]>[0][] = [];
  const d: SendDeps = {
    send: m => {
      calls.push(m);
      return send(m);
    },
    run: "first",
    claims: {
      take: (id, c) => !claims.has(id) && !!claims.set(id, c),
      get: id => claims.get(id) ?? null,
      drop: id => claims.delete(id),
    },
    findSent: () => Promise.resolve(null),
    sent: { get: id => sent.get(id) ?? null, set: (id, r) => sent.set(id, r) },
    refused: { has: id => refused.has(id), add: id => refused.add(id) },
    bounced: { at: id => bounced.get(id) ?? null, add: (id, at) => bounced.set(id, at) },
    findBounce: email => Promise.resolve(bouncing.has(email)),
  };
  return { d, sent, refused, bounced, calls };
}
const ok: SendDeps["send"] = () => Promise.resolve({ id: "m1", threadId: "t1", messageId: "<abc@mail.gmail.com>" });

describe("outreach auto-send", () => {
  it("sends only on weekdays from 8 AM to 6 PM in the owner's time zone", () => {
    expect(sendingHours(NOW, "America/Chicago")).toBe(true);
    expect(sendingHours(new Date("2026-11-18T13:30:00Z"), "America/Chicago")).toBe(false); // 7:30 AM
    expect(sendingHours(new Date("2026-11-19T00:30:00Z"), "America/Chicago")).toBe(false); // 6:30 PM
    expect(sendingHours(new Date("2026-11-21T18:00:00Z"), "America/Chicago")).toBe(false); // Saturday
  });

  it("sends one first email a call, to a found address, and marks it sent", async () => {
    const s = store();
    const guess = seed(s, "guess");
    const found = seed(s, "public");
    const { d, calls, sent } = deps(ok);
    expect(await sendNext(s, NOW, d)).toContain("sent the first email");
    expect(calls).toEqual([{ to: found.email, subject: found.subject, text: found.body }]);
    expect(s.person(found.id)?.stage).toBe("sent");
    expect(s.person(found.id)?.sent_on).toBe(DAY);
    expect(sent.get(found.id)).toEqual({ threadId: "t1", messageId: "<abc@mail.gmail.com>" });
    expect(s.person(guess.id)?.stage).toBe("drafted");
    expect(await sendNext(s, NOW, d)).toBeNull();
  });

  it("sends a guessed address the owner marked checked", async () => {
    const s = store();
    const guess = seed(s, "guess");
    s.promote(guess.id);
    const { d } = deps(ok);
    await sendNext(s, NOW, d);
    expect(s.person(guess.id)?.stage).toBe("sent");
  });

  it("sends nothing when autoSend is off or outside sending hours", async () => {
    const s = store();
    seed(s);
    const { d, calls } = deps(ok);
    expect(await sendNext(s, new Date("2026-11-21T18:00:00Z"), d)).toBeNull();
    config.outreach = { ...config.outreach, autoSend: false };
    expect(await sendNext(s, NOW, d)).toBeNull();
    expect(calls).toEqual([]);
  });

  it("follows up in the same thread only for an email the app sent itself", async () => {
    const s = store();
    const mine = seed(s);
    const theirs = seed(s);
    for (const p of [mine, theirs]) {
      s.setStage(p.id, "sent", "2026-11-10");
      s.setFollowUp(p.id, "Hi Sam,\nfollowing up.\nChris");
    }
    const { d, calls } = deps(ok);
    d.sent.set(mine.id, { threadId: "t9", messageId: "<first@mail.gmail.com>" });
    expect(nextToSend(s, NOW, d)).toEqual({ person: expect.objectContaining({ id: mine.id }) as Person, followUp: true });
    await sendNext(s, NOW, d);
    expect(calls[0]).toEqual({
      to: mine.email,
      subject: `Re: ${mine.subject}`,
      text: "Hi Sam,\nfollowing up.\nChris",
      thread: { threadId: "t9", messageId: "<first@mail.gmail.com>" },
    });
    expect(s.person(mine.id)?.stage).toBe("followed_up");
    expect(s.person(theirs.id)?.stage).toBe("sent");
    expect(await sendNext(s, NOW, d)).toBeNull();
  });

  it("counts an unknown outcome as sent, and does not retry a refused address", async () => {
    const s = store();
    const unsure = seed(s);
    const { d } = deps(() => Promise.reject(new GmailSendError("timeout", true)));
    expect(await sendNext(s, NOW, d)).toContain("may not have gone out");
    expect(s.person(unsure.id)?.stage).toBe("sent");

    const s2 = store();
    const bad = seed(s2);
    const refusing = deps(() => Promise.reject(new GmailSendError("Gmail send rejected (400)", false)));
    expect(await sendNext(s2, NOW, refusing.d)).toContain("could not send");
    expect(s2.person(bad.id)?.stage).toBe("drafted");
    expect(await sendNext(s2, NOW, refusing.d)).toBeNull();
    expect(refusing.calls.length).toBe(1);
  });
  it("sends guessed addresses up to guessedPerDay a day", async () => {
    config.outreach = { ...config.outreach, guessedPerDay: 1 };
    const s = store();
    const a = seed(s, "guess");
    const b = seed(s, "guess");
    const { d, calls } = deps(ok);
    await sendNext(s, NOW, d);
    expect(s.person(a.id)?.stage).toBe("sent");
    expect(await sendNext(s, NOW, d)).toBeNull();
    expect(s.person(b.id)?.stage).toBe("drafted");
    await sendNext(s, new Date("2026-11-19T18:00:00Z"), d);
    expect(s.person(b.id)?.stage).toBe("sent");
    expect(calls.length).toBe(2);
  });

  it("closes an address whose email bounced, and stops guessing after two bounces", async () => {
    config.outreach = { ...config.outreach, guessedPerDay: 5 };
    const s = store();
    const [a, b, c] = [seed(s, "guess"), seed(s, "guess"), seed(s, "guess")];
    const bouncing = new Set([a.email, b.email]);
    const { d, bounced } = deps(ok, bouncing);
    await sendNext(s, NOW, d);
    await sendNext(s, NOW, d);
    // The second send looked first and found the first bounce; this check finds the second.
    const found = await checkBounces(s, NOW, d);
    expect(found.length).toBe(1);
    expect(found[0]).toContain(b.email);
    expect(s.person(a.id)?.stage).toBe("closed");
    expect(bounced.get(b.id)).toBe(NOW.toISOString());
    expect(await sendNext(s, NOW, d)).toBeNull();
    expect(s.person(c.id)?.stage).toBe("drafted");
    // A found address still goes out, and a bounce already seen is not looked for again.
    const listed = seed(s, "public");
    await sendNext(s, NOW, d);
    expect(s.person(listed.id)?.stage).toBe("sent");
    expect(await checkBounces(s, NOW, d)).toEqual([]);
  });

  it("sends one email when two sends overlap", async () => {
    const s = store();
    const only = seed(s);
    const { d, calls } = deps(ok);
    await Promise.all([sendNext(s, NOW, d), sendNext(s, NOW, d)]);
    expect(calls.length).toBe(1);
    expect(s.person(only.id)?.stage).toBe("sent");
  });

  // The process exits while Gmail takes the email, before the outcome reaches the database: the app
  // that starts next looks for it in the Sent folder instead of sending it again.
  const restart = (d: SendDeps, found: () => Promise<SentRecord | null>) => {
    const calls: Parameters<SendDeps["send"]>[0][] = [];
    const after = {
      ...d,
      run: "after-restart",
      findSent: found,
      send: (m: Parameters<SendDeps["send"]>[0]) => {
        calls.push(m);
        return ok(m);
      },
    };
    return { after, calls };
  };

  it("after a restart, marks an email Gmail took as sent instead of sending it again", async () => {
    const s = store();
    const person = seed(s);
    const first = deps(() => new Promise(() => {}));
    void sendNext(s, NOW, first.d);
    await Bun.sleep(0);
    expect(first.calls.length).toBe(1);
    const { after, calls } = restart(first.d, () => Promise.resolve({ threadId: "t7", messageId: "" }));
    await sendNext(s, NOW, after);
    expect(calls).toEqual([]);
    expect(s.person(person.id)?.stage).toBe("sent");
    expect(first.sent.get(person.id)).toEqual({ threadId: "t7", messageId: "" });
  });

  it("after a restart, leaves an email it cannot find in Sent for the owner to check", async () => {
    for (const found of [() => Promise.resolve(null), () => Promise.reject(new Error("Gmail 503"))]) {
      const s = store();
      const person = seed(s);
      const first = deps(() => new Promise(() => {}));
      void sendNext(s, NOW, first.d);
      await Bun.sleep(0);
      const { after, calls } = restart(first.d, found);
      await sendNext(s, NOW, after);
      await sendNext(s, NOW, after);
      expect(calls).toEqual([]);
      expect(s.person(person.id)?.stage).toBe("drafted");
      expect(first.refused.has(person.id)).toBe(true);
    }
  });

  it("keeps sending when the bounce search fails", async () => {
    const s = store();
    const first = seed(s);
    const second = seed(s);
    const { d } = deps(ok);
    d.findBounce = () => Promise.reject(new Error("Gmail 503"));
    await sendNext(s, NOW, d);
    await sendNext(s, NOW, d);
    expect([s.person(first.id)?.stage, s.person(second.id)?.stage]).toEqual(["sent", "sent"]);
  });
});
