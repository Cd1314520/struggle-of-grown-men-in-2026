import { afterEach, describe, expect, it } from "bun:test";
import { rejects } from "node:assert/strict";
import { Database } from "bun:sqlite";
import { outreachStore, type Person } from "../src/leads";
import { changePerson, dropLead, outreachState, replyBumps, searchPages, syncOutreachMail } from "../src/outreach-leads-api";
import { followUpsDue } from "../src/outreach-plan";
import { migrate } from "../src/schema";

const open: Database[] = [];
const store = () => {
  const db = new Database(":memory:");
  migrate(db);
  open.push(db);
  return outreachStore(db);
};
afterEach(() => {
  for (const db of open.splice(0)) db.close();
});

const NOW = new Date("2026-11-18T18:00:00Z");
const DAY = "2026-11-18";
let n = 0;
function seed(s: ReturnType<typeof store>, confidence: Person["email_confidence"] = "high") {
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
    email_source: "public",
    email_confidence: confidence,
    subject: "Hi",
    body: "Hi Sam,\nshort.",
    drafted_on: DAY,
  });
  if (!person) throw new Error("no person");
  return { lead, person };
}

describe("outreach page state", () => {
  it("outreachState sorts people into today, follow-ups, waiting, check first, replied, done", () => {
    const s = store();
    const today = seed(s);
    const low = seed(s, "low");
    const waiting = seed(s);
    s.setStage(waiting.person.id, "sent", DAY);
    const due = seed(s);
    s.setStage(due.person.id, "sent", "2026-11-10");
    const replied = seed(s);
    s.setStage(replied.person.id, "replied", DAY);
    const done = seed(s);
    s.setStage(done.person.id, "closed", DAY);
    const state = outreachState(s, NOW);
    const ids = (k: keyof typeof state) => (state[k] as { person: Person }[]).map(i => i.person.id);
    expect(ids("today")).toEqual([today.person.id]);
    expect(ids("checkFirst")).toEqual([low.person.id]);
    expect(ids("waiting")).toEqual([waiting.person.id]);
    expect(ids("followUps")).toEqual([due.person.id]);
    expect(ids("replied")).toEqual([replied.person.id]);
    expect(ids("done")).toEqual([done.person.id]);
    expect(state.sentToday).toBe(1);
    expect(state.day).toBe(DAY);
    expect(state.gmail).toBe(false);
  });

  it("changePerson to sent stamps today, and refuses an unknown stage or person", () => {
    const s = store();
    const { person } = seed(s, "low");
    expect(changePerson(person.id, { promote: true }, s, NOW)).toBeNull();
    expect(s.person(person.id)?.promoted).toBe(1);
    expect(changePerson(person.id, { stage: "sent" }, s, NOW)).toBeNull();
    expect(s.person(person.id)?.sent_on).toBe(DAY);
    expect(changePerson(person.id, { stage: "ghosted" }, s, NOW)).toContain("stage must be one of");
    expect(changePerson(999, { stage: "sent" }, s, NOW)).toBe("no such person");
  });

  it("dropLead hides its drafts", () => {
    const s = store();
    const { lead } = seed(s);
    expect(dropLead(lead.id, s)).toBeNull();
    expect(outreachState(s, NOW).today).toEqual([]);
    expect(dropLead(999, s)).toBe("no such lead");
  });

  it("replyBumps picks sent people whose address wrote", () => {
    const s = store();
    const a = seed(s).person,
      b = seed(s).person,
      c = seed(s).person;
    s.setStage(a.id, "sent", DAY);
    s.setStage(b.id, "followed_up", DAY);
    expect(replyBumps(s.people(), new Set([a.email, b.email, c.email]))).toEqual([a.id, b.id]);
  });

  it("skips the mail check without Gmail", async () => {
    const s = store();
    s.setStage(seed(s).person.id, "sent", DAY);
    expect(await syncOutreachMail(s)).toEqual({ checked: 0, replied: 0 });
  });

  // A mailbox holding `mail` from each address, newest first, as the sync searches it.
  const mailbox = (
    mail: Record<string, { thread?: string; subject: string; receivedMs?: number; autoReply?: boolean }[]>,
    sent: Record<number, string> = {},
    onSearch = () => {},
  ) => ({
    connected: () => true,
    search: (query: string) => {
      onSearch();
      return Promise.resolve(mail[/^from:(\S+)/.exec(query)?.[1] ?? ""] ?? []);
    },
    sent: (id: number) => (sent[id] ? { threadId: sent[id], messageId: "<m@example.com>" } : null),
  });
  const before = Date.parse("2026-11-16T18:00:00Z"),
    after = Date.parse("2026-11-19T18:00:00Z");

  it("counts as a reply only mail after the outreach that answers it", async () => {
    const s = store();
    const [a, b, c, d] = [seed(s).person, seed(s).person, seed(s).person, seed(s).person];
    for (const p of [a, b, c, d]) s.setStage(p.id, "sent", DAY);
    const mail = mailbox(
      {
        // Wrote before the outreach, in another thread: not a reply.
        [a.email]: [{ thread: "old", subject: "Newsletter", receivedMs: before }],
        // Answered in the thread the app sent.
        [b.email]: [{ thread: "tb", subject: "Re: Hi", receivedMs: after }],
        // Sent by hand (no thread on record): an earlier email is not a reply, a Re: after it is.
        [c.email]: [{ subject: "Re: Hi", receivedMs: before }],
        [d.email]: [
          { subject: "Hello again", receivedMs: after },
          { subject: "RE: Hi", receivedMs: after },
        ],
      },
      { [a.id]: "ta", [b.id]: "tb" },
    );
    expect(await syncOutreachMail(s, mail)).toEqual({ checked: 4, replied: 2 });
    expect([a, b, c, d].map(p => s.person(p.id)?.stage)).toEqual(["sent", "replied", "sent", "replied"]);
  });

  it("marks only the outreach a reply answers when two share an address", async () => {
    const s = store();
    const a = seed(s).person;
    const lead = seed(s).lead;
    const b = s.addPerson({ ...a, lead_id: lead.id });
    if (!b) throw new Error("no second person");
    for (const p of [a, b]) s.setStage(p.id, "sent", DAY);
    const mail = mailbox({ [a.email]: [{ thread: "ta", subject: "Re: Hi", receivedMs: after }] }, { [a.id]: "ta", [b.id]: "tb" });
    expect(await syncOutreachMail(s, mail)).toEqual({ checked: 2, replied: 1 });
    expect([a, b].map(p => s.person(p.id)?.stage)).toEqual(["replied", "sent"]);
  });

  it("does not take mail from before the app sent the email, even the same day", async () => {
    const s = store();
    const p = seed(s).person;
    s.setStage(p.id, "sent", DAY);
    const mail = mailbox({ [p.email]: [{ thread: "tp", subject: "Re: Hi", receivedMs: after - 3_600_000 }] }, { [p.id]: "tp" });
    mail.sent = () => ({ threadId: "tp", messageId: "<m@example.com>", at: new Date(after).toISOString() });
    expect(await syncOutreachMail(s, mail)).toEqual({ checked: 1, replied: 0 });
  });

  it("takes a Re: reply to an email the app sent that came in a new thread", async () => {
    const s = store();
    const p = seed(s).person;
    s.setStage(p.id, "sent", DAY);
    const mail = mailbox({ [p.email]: [{ thread: "new", subject: "Re: Hi", receivedMs: after }] }, { [p.id]: "tp" });
    expect(await syncOutreachMail(s, mail)).toEqual({ checked: 1, replied: 1 });
  });

  it("gives a reply in a new thread to one outreach only, the one sent last before it", async () => {
    const s = store();
    const a = seed(s).person;
    const lead = seed(s).lead;
    const b = s.addPerson({ ...a, lead_id: lead.id });
    if (!b) throw new Error("no second person");
    for (const p of [a, b]) s.setStage(p.id, "sent", DAY);
    const times: Record<number, string> = { [a.id]: "2026-11-18T15:00:00Z", [b.id]: "2026-11-18T17:00:00Z" };
    const mail = {
      ...mailbox({ [a.email]: [{ thread: "new", subject: "AW: Hi", receivedMs: after }] }),
      sent: (id: number) => ({ threadId: `t${id}`, messageId: "<m@example.com>", at: times[id] ?? "" }),
    };
    expect(await syncOutreachMail(s, mail)).toEqual({ checked: 2, replied: 1 });
    expect([a, b].map(p => s.person(p.id)?.stage)).toEqual(["sent", "replied"]);
  });

  // Two outreach records to one address with one title, sent at 15:00 and 17:00, answered in new threads.
  const twoToOne = (s: ReturnType<typeof store>) => {
    const a = seed(s).person;
    const lead = seed(s).lead;
    const b = s.addPerson({ ...a, lead_id: lead.id });
    if (!b) throw new Error("no second person");
    for (const p of [a, b]) s.setStage(p.id, "sent", DAY);
    const times: Record<number, string> = { [a.id]: "2026-11-18T15:00:00Z", [b.id]: "2026-11-18T17:00:00Z" };
    const kept = new Map<number, string>();
    const box: { id: string; thread: string; subject: string; receivedMs: number }[] = [];
    const mail = {
      ...mailbox({ [a.email]: box }),
      sent: (id: number) => ({ threadId: `t${id}`, messageId: "<m@example.com>", at: times[id] ?? "" }),
      replies: { get: (id: number) => kept.get(id) ?? null, set: (id: number, m: string) => void kept.set(id, m) },
    };
    return { a, b, box, mail, kept };
  };

  it("gives two replies in new threads to two outreach records to one person, one each", async () => {
    const s = store();
    const { a, b, box, mail } = twoToOne(s);
    box.push({ id: "m2", thread: "n2", subject: "Re: Hi", receivedMs: after + 3_600_000 }, { id: "m1", thread: "n1", subject: "Re: Hi", receivedMs: after });
    expect(await syncOutreachMail(s, mail)).toEqual({ checked: 2, replied: 2 });
    expect([a, b].map(p => s.person(p.id)?.stage)).toEqual(["replied", "replied"]);
  });

  it("keeps a reply with the outreach it was given, on later checks too", async () => {
    const s = store();
    const { a, b, box, mail, kept } = twoToOne(s);
    box.push({ id: "m1", thread: "n1", subject: "Re: Hi", receivedMs: after });
    expect(await syncOutreachMail(s, mail)).toEqual({ checked: 2, replied: 1 });
    expect(kept.get(b.id)).toBe("m1");
    // The next check does not hand the same reply to the other record, even once the owner closed this one.
    expect(await syncOutreachMail(s, mail)).toEqual({ checked: 1, replied: 0 });
    s.setStage(b.id, "closed", DAY);
    expect(await syncOutreachMail(s, mail)).toEqual({ checked: 1, replied: 0 });
    expect(s.person(a.id)?.stage).toBe("sent");
    // A second reply is the other record's.
    box.unshift({ id: "m2", thread: "n2", subject: "Re: Hi", receivedMs: after + 3_600_000 });
    expect(await syncOutreachMail(s, mail)).toEqual({ checked: 1, replied: 1 });
    expect(kept.get(a.id)).toBe("m2");
  });

  it("does not move a reply from an outreach marked replied before replies were kept", async () => {
    const s = store();
    const { a, b, box, mail } = twoToOne(s);
    s.setStage(b.id, "replied", DAY);
    box.push({ id: "m1", thread: "n1", subject: "Re: Hi", receivedMs: after });
    expect(await syncOutreachMail(s, mail)).toEqual({ checked: 1, replied: 0 });
    expect(s.person(a.id)?.stage).toBe("sent");
  });

  it("does not take mail from before an email sent by hand, even the same day", async () => {
    const s = store();
    const p = seed(s).person;
    s.setStage(p.id, "sent", DAY);
    const mail = { ...mailbox({ [p.email]: [{ subject: "Re: Hi", receivedMs: NOW.getTime() - 3_600_000 }] }), sentByHand: () => NOW.toISOString() };
    expect(await syncOutreachMail(s, mail)).toEqual({ checked: 1, replied: 0 });
  });

  it("reads the second page of a person's mail", async () => {
    const pages: (string | undefined)[] = [];
    const got = await searchPages("from:sam@example.com", 100, (_q, max, page) => {
      pages.push(page);
      return Promise.resolve(
        page
          ? { messages: [{ id: "2", from: "", subject: "Re: Hi", snippet: "", date: "" }], next: null }
          : { messages: Array.from({ length: Math.min(25, max) }, (_, i) => ({ id: `1-${i}`, from: "", subject: "x", snippet: "", date: "" })), next: "p2" },
      );
    });
    expect(pages).toEqual([undefined, "p2"]);
    expect(got.length).toBe(26);
    expect(got.at(-1)?.subject).toBe("Re: Hi");
  });

  it("asks for more than one page of mail from a person", async () => {
    const s = store();
    const p = seed(s).person;
    s.setStage(p.id, "sent", DAY);
    const asked: number[] = [];
    const mail = {
      ...mailbox({}),
      search: (_q: string, max: number) => {
        asked.push(max);
        return Promise.resolve([]);
      },
    };
    await syncOutreachMail(s, mail);
    expect(asked[0]).toBeGreaterThan(10);
  });

  // An out-of-office answer in the thread, or titled Re:, is no reply: the follow-up still goes out.
  it("does not take an auto-reply as a reply, and keeps the follow-up due", async () => {
    const s = store();
    const [a, b] = [seed(s).person, seed(s).person];
    for (const p of [a, b]) s.setStage(p.id, "sent", "2026-11-10");
    const mail = mailbox(
      {
        [a.email]: [{ thread: "ta", subject: "Re: Hi", receivedMs: after, autoReply: true }],
        [b.email]: [{ thread: "new", subject: "Automatic reply: Hi", receivedMs: after, autoReply: true }],
      },
      { [a.id]: "ta", [b.id]: "tb" },
    );
    expect(await syncOutreachMail(s, mail)).toEqual({ checked: 2, replied: 0 });
    expect([a, b].map(p => s.person(p.id)?.stage)).toEqual(["sent", "sent"]);
    expect(followUpsDue(s.people(), DAY, 5).map(p => p.id)).toEqual([a.id, b.id]);
  });

  it("still takes a person's own reply that came after their auto-reply", async () => {
    const s = store();
    const p = seed(s).person;
    s.setStage(p.id, "sent", DAY);
    const mail = mailbox(
      {
        [p.email]: [
          { thread: "tp", subject: "Re: Hi", receivedMs: after, autoReply: true },
          { thread: "tp", subject: "Re: Hi", receivedMs: after + 86_400_000, autoReply: false },
        ],
      },
      { [p.id]: "tp" },
    );
    expect(await syncOutreachMail(s, mail)).toEqual({ checked: 1, replied: 1 });
    expect(s.person(p.id)?.stage).toBe("replied");
  });

  it("takes an answer from another address in the thread the app sent, but not an automatic one", async () => {
    const s = store();
    const [a, b] = [seed(s).person, seed(s).person];
    for (const p of [a, b]) s.setStage(p.id, "sent", DAY);
    const mail = {
      ...mailbox({}, { [a.id]: "ta", [b.id]: "tb" }),
      thread: (id: string) => Promise.resolve([{ id: `m-${id}`, thread: id, subject: "Re: Hi", receivedMs: after, autoReply: id === "tb" }]),
    };
    expect(await syncOutreachMail(s, mail)).toEqual({ checked: 2, replied: 1 });
    expect([a, b].map(p => s.person(p.id)?.stage)).toEqual(["replied", "sent"]);
  });

  it("takes an AW: reply to an email sent by hand", async () => {
    const s = store();
    const p = seed(s).person;
    s.setStage(p.id, "sent", DAY);
    const mail = mailbox({ [p.email]: [{ subject: "AW: Hi", receivedMs: after }] });
    expect(await syncOutreachMail(s, mail)).toEqual({ checked: 1, replied: 1 });
  });

  it("leaves a person the owner closed while the mail check ran", async () => {
    const s = store();
    const p = seed(s).person;
    s.setStage(p.id, "sent", DAY);
    const mail = mailbox({ [p.email]: [{ thread: "t1", subject: "Re: hi", receivedMs: after }] }, { [p.id]: "t1" }, () => s.setStage(p.id, "closed", DAY));
    expect(await syncOutreachMail(s, mail)).toEqual({ checked: 1, replied: 0 });
    expect(s.person(p.id)?.stage).toBe("closed");
  });

  it("never keeps a reply's id without the stage that came from it", async () => {
    const s = store();
    const { person } = seed(s);
    s.setStage(person.id, "sent", DAY);
    const kept = new Map<number, string>();
    const box: { id: string; thread: string; subject: string; receivedMs: number }[] = [{ id: "m1", thread: "t", subject: "Re: Hi", receivedMs: after }];
    const mail = {
      ...mailbox({ [person.email]: box }),
      sent: (id: number) => ({ threadId: "t", messageId: "<m@example.com>", at: id ? "2026-11-18T15:00:00Z" : "" }),
      replies: { get: (id: number) => kept.get(id) ?? null, set: (id: number, m: string) => void kept.set(id, m) },
    };
    const stopped = {
      ...s,
      setStage: () => {
        throw new Error("stopped");
      },
    };
    await rejects(syncOutreachMail(stopped, mail), /stopped/);
    expect(kept.size).toBe(0);
    expect(await syncOutreachMail(s, mail)).toEqual({ checked: 1, replied: 1 });
    expect(kept.get(person.id)).toBe("m1");
  });
});
