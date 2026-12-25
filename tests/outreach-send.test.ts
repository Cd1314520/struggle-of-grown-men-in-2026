import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { Database } from "bun:sqlite";
import { config } from "../src/config";
import { GmailSendError } from "../src/gmail";
import { outreachStore, type Person } from "../src/leads";
import { changePerson, outreachState, syncOutreachMail, type MailCheck } from "../src/outreach-leads-api";
import {
  bounceQuery,
  checkBounces,
  findBounceWith,
  nextToSend,
  sendingHours,
  sendNext,
  storedDeps,
  unsureSends,
  type SendClaim,
  type SendDeps,
} from "../src/outreach-send";
import { migrate } from "../src/schema";

const open: Database[] = [];
const store = () => {
  const db = new Database(":memory:");
  migrate(db);
  open.push(db);
  return Object.assign(outreachStore(db), { db });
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
// k sends later the same day: sends are 15 minutes apart at the least.
const at = (k: number) => new Date(NOW.getTime() + k * 16 * 60_000);
// A claim's time is when it was taken: the call's time plus however long the call has run.
const soonAfter = (t: Date) => (iso: string | null | undefined) => {
  const ms = Date.parse(iso ?? "") - t.getTime();
  return ms >= 0 && ms < 2000;
};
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

// The same person drafted again: the same lead and address.
function again(s: ReturnType<typeof store>, p: Person) {
  const { lead_id, name, role, profile_url, email, email_source, email_confidence, subject, body, drafted_on } = p;
  const person = s.addPerson({ lead_id, name, role, profile_url, email, email_source, email_confidence, subject, body, drafted_on });
  if (!person) throw new Error("not drafted again");
  return person;
}

// The app's own deps on the store's database (claims, sent, refused, unsure and bounces in its kv
// table), with the mailbox replaced.
function deps(s: ReturnType<typeof store>, send: SendDeps["send"], bouncing: ReadonlySet<string> = new Set()) {
  const calls: Parameters<SendDeps["send"]>[0][] = [];
  const d: SendDeps = {
    ...storedDeps(s.db, "first"),
    send: m => {
      calls.push(m);
      return send(m);
    },
    findSent: () => Promise.resolve(null),
    findBounce: email => Promise.resolve(bouncing.has(email)),
  };
  return { d, sent: d.sent, refused: d.refused, bounced: d.bounced, calls };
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
    const { d, calls, sent } = deps(s, ok);
    expect(await sendNext(s, NOW, d)).toContain("sent the first email");
    expect(calls).toEqual([{ to: found.email, subject: found.subject, text: found.body, delivery: expect.stringMatching(/^outreach-[0-9a-f-]+$/) as string }]);
    expect(s.person(found.id)?.stage).toBe("sent");
    expect(s.person(found.id)?.sent_on).toBe(DAY);
    expect(sent.get(found.id)).toEqual({
      threadId: "t1",
      messageId: "<abc@mail.gmail.com>",
      at: expect.any(String) as string,
      startedAt: expect.any(String) as string,
    });
    expect(s.person(guess.id)?.stage).toBe("drafted");
    expect(await sendNext(s, at(1), d)).toBeNull();
  });

  it("sends a guessed address the owner marked checked", async () => {
    const s = store();
    const guess = seed(s, "guess");
    s.promote(guess.id);
    const { d } = deps(s, ok);
    await sendNext(s, NOW, d);
    expect(s.person(guess.id)?.stage).toBe("sent");
  });

  it("sends nothing when autoSend is off or outside sending hours", async () => {
    const s = store();
    seed(s);
    const { d, calls } = deps(s, ok);
    expect(await sendNext(s, new Date("2026-11-21T18:00:00Z"), d)).toBeNull();
    config.outreach = { ...config.outreach, autoSend: false };
    expect(await sendNext(s, NOW, d)).toBeNull();
    expect(calls).toEqual([]);
  });

  it("stops before claiming if auto-send is disabled during the bounce search", async () => {
    const s = store();
    const previous = seed(s);
    seed(s);
    const { d, calls, sent } = deps(s, ok);
    s.setStage(previous.id, "sent", DAY);
    sent.set(previous.id, { threadId: "t1", messageId: "<m1@example.com>", at: NOW.toISOString() });
    const searching = Promise.withResolvers<boolean>();
    const bounce = Promise.withResolvers<boolean>();
    d.findBounce = () => {
      searching.resolve(true);
      return bounce.promise;
    };
    const sending = sendNext(s, NOW, d);
    await searching.promise;
    config.outreach = { ...config.outreach, autoSend: false };
    bounce.resolve(false);
    expect(await sending).toBeNull();
    expect(calls).toEqual([]);
    expect(d.claims.last()).toBeNull();
  });

  it("follows up in the same thread only for an email the app sent itself", async () => {
    const s = store();
    const mine = seed(s);
    const theirs = seed(s);
    for (const p of [mine, theirs]) {
      s.setStage(p.id, "sent", "2026-11-10");
      s.setFollowUp(p.id, "Hi Sam,\nfollowing up.\nChris");
    }
    const { d, calls } = deps(s, ok);
    d.sent.set(mine.id, { threadId: "t9", messageId: "<first@mail.gmail.com>" });
    expect(nextToSend(s, NOW, d)).toEqual({ person: expect.objectContaining({ id: mine.id }) as Person, followUp: true });
    await sendNext(s, NOW, d);
    expect(calls[0]).toEqual({
      to: mine.email,
      subject: `Re: ${mine.subject}`,
      text: "Hi Sam,\nfollowing up.\nChris",
      thread: { threadId: "t9", messageId: "<first@mail.gmail.com>" },
      delivery: expect.any(String) as string,
    });
    expect(s.person(mine.id)?.stage).toBe("followed_up");
    expect(s.person(theirs.id)?.stage).toBe("sent");
    expect(await sendNext(s, at(1), d)).toBeNull();
  });

  it("leaves an unknown outcome for the owner to confirm, never sends it again, and does not retry a refused address", async () => {
    const s = store();
    const unsure = seed(s);
    const other = seed(s);
    const { d, calls } = deps(s, () => Promise.reject(new GmailSendError("timeout", true)));
    expect(await sendNext(s, NOW, d)).toContain("may not have gone out");
    // Not counted as sent: no sent stage or record, so neither the day's count nor follow-ups take it as sent.
    expect(s.person(unsure.id)?.stage).toBe("drafted");
    expect(d.sent.get(unsure.id)).toBeNull();
    expect(d.unsure.get(unsure.id)?.to).toBe(unsure.email);
    expect(d.refused.has(unsure.id)).toBe(true);
    expect(d.claims.open()).toEqual([]);
    // Gmail may have taken it: the next send still waits the gap, and this one is never sent again.
    expect(soonAfter(NOW)(d.claims.last())).toBe(true);
    expect(await sendNext(s, new Date(NOW.getTime() + 60_000), d)).toBeNull();
    await sendNext(s, at(1), d);
    expect(calls.map(c => c.to)).toEqual([unsure.email, other.email]);

    const s2 = store();
    const bad = seed(s2);
    const refusing = deps(s2, () => Promise.reject(new GmailSendError("Gmail send rejected (400)", false)));
    expect(await sendNext(s2, NOW, refusing.d)).toContain("could not send");
    expect(s2.person(bad.id)?.stage).toBe("drafted");
    expect(await sendNext(s2, at(1), refusing.d)).toBeNull();
    expect(refusing.calls.length).toBe(1);
  });
  it("does not let a refused draft hold the day's last place", () => {
    config.outreach = { ...config.outreach, perDay: 1 };
    const s = store();
    const [top, next] = [seed(s), seed(s)];
    const { d } = deps(s, ok);
    d.refused.add(top.id);
    expect(nextToSend(s, NOW, d)?.person.id).toBe(next.id);
  });

  it("does not let an unchecked guess it may not send hold the day's last place", () => {
    config.outreach = { ...config.outreach, perDay: 1 };
    const s = store();
    const [top, next] = [seed(s, "guess"), seed(s)];
    // A guessed address the scout rated above low still waits for the owner's check when guesses may not go out.
    s.db.run("UPDATE outreach_people SET email_confidence = 'medium' WHERE id = ?", [top.id]);
    const { d } = deps(s, ok);
    expect(nextToSend(s, NOW, d, { guesses: false })?.person.id).toBe(next.id);
  });

  it("still counts an unchecked guess sent today and set back to drafted against the day's places", () => {
    config.outreach = { ...config.outreach, perDay: 1 };
    const s = store();
    const [top, next] = [seed(s, "guess"), seed(s)];
    const { d } = deps(s, ok);
    const unsure = unsureSends(s.db, "first");
    expect(changePerson(top.id, { stage: "sent" }, s, NOW, unsure)).toBeNull();
    expect(changePerson(top.id, { stage: "drafted" }, s, NOW, unsure)).toBeNull();
    expect([s.person(top.id)?.stage, s.person(top.id)?.sent_on]).toEqual(["drafted", DAY]);
    expect(nextToSend(s, NOW, d, { guesses: false })).toBeNull();
    expect(next.stage).toBe("drafted");
  });

  it("counts a refused draft the owner then sent by hand today against the day's places", () => {
    config.outreach = { ...config.outreach, perDay: 1 };
    const s = store();
    const [top, next] = [seed(s), seed(s)];
    const { d } = deps(s, ok);
    d.refused.add(top.id);
    expect(changePerson(top.id, { stage: "sent" }, s, NOW, unsureSends(s.db, "first"))).toBeNull();
    expect(d.refused.has(top.id)).toBe(true);
    expect(nextToSend(s, NOW, d)).toBeNull();
    expect(next.stage).toBe("drafted");
  });

  it("holds a draft the owner copied to send by hand, so the app does not send it until the hold ends", async () => {
    const s = store();
    const [top, next] = [seed(s), seed(s)];
    const { d, calls } = deps(s, ok);
    const unsure = unsureSends(s.db, "first");
    expect(changePerson(top.id, { hold: true, from: "drafted" }, s, NOW, unsure)).toBeNull();
    // Even a send already chosen before the copy cannot take it: the claim checks the hold.
    expect(
      d.claims.take({ delivery: "x", person: top.id, lead: top.lead_id, to: top.email, subject: "s", at: NOW.toISOString(), run: "first", followUp: false }),
    ).toBe(false);
    expect(nextToSend(s, NOW, d)?.person.id).toBe(next.id);
    await sendNext(s, NOW, d);
    expect(calls.map(c => c.to)).toEqual([next.email]);
    expect(s.person(top.id)?.stage).toBe("drafted");
    // Once the hold ends without the owner marking it sent, the app still does not send it: it may have gone out by hand.
    expect(nextToSend(s, new Date(NOW.getTime() + 11 * 60_000), d)).toBeNull();
  });

  it("does not hold a draft for copying while the app is sending it", () => {
    const s = store();
    const person = seed(s);
    const { d } = deps(s, ok);
    expect(
      d.claims.take({
        delivery: "y",
        person: person.id,
        lead: person.lead_id,
        to: person.email,
        subject: "s",
        at: NOW.toISOString(),
        run: "first",
        followUp: false,
      }),
    ).toBe(true);
    expect(changePerson(person.id, { hold: true, from: "drafted" }, s, NOW, unsureSends(s.db, "first"))).toContain("being sent");
  });

  it("does not hold an email for copying once the app sent it after the page last looked", async () => {
    const s = store();
    const person = seed(s);
    const { d } = deps(s, ok);
    // The page saw a draft; the app sent it and dropped its claim before the copy reached the app.
    expect(await sendNext(s, NOW, d)).not.toBeNull();
    expect(d.claims.open()).toEqual([]);
    const unsure = unsureSends(s.db, "first");
    expect(changePerson(person.id, { hold: true, from: "drafted" }, s, NOW, unsure)).toContain("refresh");
    expect(d.held?.(person.id, NOW)).toBe(false);
    // Copying the follow-up works once there is one: until then there is only the first email to copy.
    expect(changePerson(person.id, { hold: true, from: "sent" }, s, NOW, unsure)).toContain("not drafted yet");
    expect(unsure.copiedAt(person.id, true)).toBeNull();
    s.setFollowUp(person.id, "Following up.");
    expect(changePerson(person.id, { hold: true, from: "sent" }, s, NOW, unsure)).toBeNull();
    expect(changePerson(person.id, { hold: true }, s, NOW, unsure)).toContain("from");
  });

  it("takes a reply that came after the owner copied an email and before he marked it sent", async () => {
    const s = store();
    const person = seed(s);
    const unsure = unsureSends(s.db, "first");
    expect(changePerson(person.id, { hold: true, from: "drafted" }, s, NOW, unsure)).toBeNull();
    // Sent by hand right away, marked sent the next day; the reply came in between.
    const marked = new Date(NOW.getTime() + 86_400_000);
    expect(changePerson(person.id, { stage: "sent" }, s, marked, unsure)).toBeNull();
    expect(unsure.sentByHand(person.id)).toBe(NOW.toISOString());
    const mail = {
      connected: () => true,
      search: () => Promise.resolve([{ id: "r1", subject: `Re: ${person.subject}`, receivedMs: NOW.getTime() + 3_600_000 }]),
      sent: () => null,
      sentByHand: (id: number) => unsure.sentByHand(id),
    };
    expect(await syncOutreachMail(s, mail)).toEqual({ checked: 1, replied: 1 });
  });

  it("keeps an email Gmail took as sent when saving it fails, and records it on a later call", async () => {
    const s = store();
    const [person, other] = [seed(s), seed(s)];
    const { d, calls } = deps(s, ok);
    let failing = true;
    const broken = {
      ...s,
      setStage: (...a: Parameters<typeof s.setStage>) => {
        if (failing) throw new Error("database is locked");
        return s.setStage(...a);
      },
    };
    expect(await sendNext(broken, NOW, d)).toContain("could not record");
    expect(calls.length).toBe(1);
    expect(d.refused.has(person.id)).toBe(false);
    // The send gap still counts from this email, and nothing else goes out meanwhile.
    expect(soonAfter(NOW)(d.claims.last())).toBe(true);
    expect(await sendNext(broken, new Date(NOW.getTime() + 60_000), d)).toContain("trying again later");
    expect(calls.length).toBe(1);
    failing = false;
    expect(await sendNext(s, new Date(NOW.getTime() + 120_000), d)).toContain("recorded");
    expect(s.person(person.id)?.stage).toBe("sent");
    expect(d.sent.get(person.id)?.threadId).toBe("t1");
    expect(calls.map(c => c.to)).toEqual([person.email]);
    expect(s.person(other.id)?.stage).toBe("drafted");
  });

  it("records an email Gmail took once the database can be written again, even when keeping its claim failed too", async () => {
    const s = store();
    const person = seed(s);
    const base = deps(s, ok);
    let failing = true;
    const d: SendDeps = {
      ...base.d,
      claims: {
        ...base.d.claims,
        keep: (...a) => {
          if (failing) throw new Error("database is locked");
          base.d.claims.keep(...a);
        },
      },
    };
    const broken = {
      ...s,
      setStage: (...a: Parameters<typeof s.setStage>) => {
        if (failing) throw new Error("database is locked");
        return s.setStage(...a);
      },
    };
    expect(await sendNext(broken, NOW, d)).toContain("could not record");
    expect(await sendNext(broken, new Date(NOW.getTime() + 60_000), d)).toContain("trying again later");
    failing = false;
    expect(await sendNext(s, new Date(NOW.getTime() + 120_000), d)).toContain("recorded");
    expect(s.person(person.id)?.stage).toBe("sent");
    expect(d.sent.get(person.id)?.threadId).toBe("t1");
    expect(d.claims.open()).toEqual([]);
    expect(base.calls.length).toBe(1);
  });

  it("goes on once the database can be written again after it could not close a finished send's claim", async () => {
    const s = store();
    const [person, other] = [seed(s), seed(s)];
    const base = deps(s, ok);
    let failing = true;
    const d: SendDeps = {
      ...base.d,
      claims: {
        ...base.d.claims,
        drop: (...a) => {
          if (failing) throw new Error("database is locked");
          base.d.claims.drop(...a);
        },
      },
    };
    await sendNext(s, NOW, d).catch(() => null);
    expect(s.person(person.id)?.stage).toBe("sent");
    // While the claim cannot be closed nothing else goes out.
    await sendNext(s, at(1), d).catch(() => null);
    expect(base.calls.length).toBe(1);
    failing = false;
    await sendNext(s, at(2), d);
    expect(d.claims.open()).toEqual([]);
    expect(s.person(person.id)?.stage).toBe("sent");
    expect(d.unsure.get(person.id)).toBeNull();
    await sendNext(s, at(4), d);
    expect(base.calls.map(c => c.to)).toEqual([person.email, other.email]);
  });

  it("leaves an unknown outcome for the owner once the database can be written again, and never sends it twice", async () => {
    const s = store();
    const [person, other] = [seed(s), seed(s)];
    const base = deps(s, () => Promise.reject(new GmailSendError("timeout", true)));
    let failing = true;
    const writes =
      <A extends unknown[]>(f: (...a: A) => void) =>
      (...a: A) => {
        if (failing) throw new Error("database is locked");
        f(...a);
      };
    const d: SendDeps = {
      ...base.d,
      claims: {
        ...base.d.claims,
        drop: writes((...a: Parameters<SendDeps["claims"]["drop"]>) => {
          base.d.claims.drop(...a);
        }),
      },
      refused: {
        ...base.d.refused,
        add: writes((id: number) => {
          base.d.refused.add(id);
        }),
      },
      unsure: {
        ...base.d.unsure,
        add: writes((id: number, c: SendClaim) => {
          base.d.unsure.add(id, c);
        }),
      },
    };
    await sendNext(s, NOW, d).catch(() => null);
    await sendNext(s, at(1), d).catch(() => null);
    expect(base.calls.length).toBe(1);
    failing = false;
    expect(await sendNext(s, at(2), d)).toContain("confirm on the page");
    expect(d.claims.open()).toEqual([]);
    expect(s.person(person.id)?.stage).toBe("drafted");
    expect(d.unsure.get(person.id)?.to).toBe(person.email);
    await sendNext(s, at(4), d);
    expect(base.calls.map(c => c.to)).toEqual([person.email, other.email]);
  });

  it("keeps when Gmail took an email, not when it was claimed", async () => {
    const s = store();
    const person = seed(s);
    const { d } = deps(s, async m => {
      await Bun.sleep(50);
      return ok(m);
    });
    await sendNext(s, NOW, d);
    expect(Date.parse(d.sent.get(person.id)?.at ?? "") - NOW.getTime()).toBeGreaterThanOrEqual(40);
  });

  it("keeps when the owner sent an email by hand", () => {
    const s = store();
    const person = seed(s);
    const unsure = unsureSends(s.db, "first");
    expect(changePerson(person.id, { stage: "sent" }, s, NOW, unsure)).toBeNull();
    expect(unsure.sentByHand(person.id)).toBe(NOW.toISOString());
  });

  it("does not wait the send gap after a send Gmail refused", async () => {
    const s = store();
    const [bad, good] = [seed(s), seed(s)];
    let first = true;
    const { d, calls } = deps(s, m => {
      if (first) {
        first = false;
        return Promise.reject(new GmailSendError("Gmail send rejected (400)", false));
      }
      return ok(m);
    });
    expect(await sendNext(s, NOW, d)).toContain("could not send");
    expect(await sendNext(s, new Date(NOW.getTime() + 60_000), d)).toContain("sent the first email");
    expect(calls.map(c => c.to)).toEqual([bad.email, good.email]);
  });

  it("sends guessed addresses up to guessedPerDay a day", async () => {
    config.outreach = { ...config.outreach, guessedPerDay: 1 };
    const s = store();
    const a = seed(s, "guess");
    const b = seed(s, "guess");
    const { d, calls } = deps(s, ok);
    await sendNext(s, NOW, d);
    expect(s.person(a.id)?.stage).toBe("sent");
    expect(await sendNext(s, at(1), d)).toBeNull();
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
    const { d, bounced } = deps(s, ok, bouncing);
    await sendNext(s, NOW, d);
    await sendNext(s, at(1), d);
    // The second send looked first and found the first bounce; this check finds the second.
    const { found, complete } = await checkBounces(s, NOW, d);
    expect(complete).toBe(true);
    expect(found.length).toBe(1);
    expect(found[0]).toContain(b.email);
    expect(s.person(a.id)?.stage).toBe("closed");
    expect(bounced.at(b.id)).toBe(NOW.toISOString());
    expect(await sendNext(s, at(2), d)).toBeNull();
    expect(s.person(c.id)?.stage).toBe("drafted");
    // A found address still goes out, and a bounce already seen is not looked for again.
    const listed = seed(s, "public");
    await sendNext(s, at(3), d);
    expect(s.person(listed.id)?.stage).toBe("sent");
    expect(await checkBounces(s, NOW, d)).toEqual({ found: [], complete: true });
  });

  const claimed = (s: ReturnType<typeof store>) => s.db.query<{ key: string }, []>("SELECT key FROM kv WHERE key GLOB 'outreach.sending.*'").all();

  it("has one email on its way at a time, even with two drafts ready", async () => {
    const s = store();
    const [a, b] = [seed(s), seed(s)];
    const both = deps(s, ok);
    await Promise.all([sendNext(s, NOW, both.d), sendNext(s, NOW, both.d)]);
    expect(both.calls.length).toBe(1);

    const s2 = store();
    const [c, e] = [seed(s2), seed(s2)];
    // Gmail holds the first send until release(); later ones go through at once.
    let release = () => {};
    const gate = new Promise<void>(resolve => (release = resolve));
    const held = deps(s2, m => gate.then(() => ok(m)));
    const first = sendNext(s2, NOW, held.d);
    await Bun.sleep(0);
    expect(claimed(s2).length).toBe(1);
    expect(await sendNext(s2, NOW, held.d)).toBeNull();
    expect(held.calls.length).toBe(1);
    release();
    await first;
    expect(claimed(s2)).toEqual([]);
    expect([s2.person(c.id)?.stage, s2.person(e.id)?.stage].sort()).toEqual(["drafted", "sent"]);
    // The next call, a quarter hour later, sends the other one.
    await sendNext(s2, at(1), held.d);
    expect([s2.person(c.id)?.stage, s2.person(e.id)?.stage]).toEqual(["sent", "sent"]);
    expect([s.person(a.id)?.stage, s.person(b.id)?.stage].sort()).toEqual(["drafted", "sent"]);
  });

  // The process exits while Gmail takes the email, before the outcome reaches the database: the app
  // that starts next, on the same database, looks for that very email in the Sent folder instead of
  // sending it again. The Sent folder here holds the emails it was handed, by delivery token.
  type Mail = Parameters<SendDeps["send"]>[0];
  const restart = (s: ReturnType<typeof store>, sentFolder: Mail[] | Error) => {
    const calls: Mail[] = [];
    const after: SendDeps = {
      ...storedDeps(s.db, "after-restart"),
      findSent: (c: SendClaim) => {
        if (sentFolder instanceof Error) return Promise.reject(sentFolder);
        const hit = sentFolder.find(m => m.delivery === c.delivery);
        return Promise.resolve(hit ? { threadId: `thread-${hit.delivery ?? ""}`, messageId: "" } : null);
      },
      send: m => {
        calls.push(m);
        return ok(m);
      },
      findBounce: () => Promise.resolve(false),
    };
    return { after, calls };
  };
  const crashMidSend = async (s: ReturnType<typeof store>) => {
    const first = deps(s, () => new Promise(() => {}));
    void sendNext(s, NOW, first.d);
    await Bun.sleep(0);
    expect(first.calls.length).toBe(1);
    expect(claimed(s).length).toBe(1);
    const [handed] = first.calls;
    if (!handed) throw new Error("nothing was handed to Gmail");
    return handed;
  };

  it("after a restart, marks an email Gmail took as sent instead of sending it again", async () => {
    const s = store();
    const person = seed(s);
    const other = seed(s);
    const handed = await crashMidSend(s);
    const { after, calls } = restart(s, [handed]);
    expect(await sendNext(s, NOW, after)).toContain("went out before the app stopped");
    expect(calls).toEqual([]);
    expect(claimed(s)).toEqual([]);
    expect(s.person(person.id)?.stage).toBe("sent");
    // Kept with a time: the claim's, when the Sent folder does not tell when Gmail took it.
    expect(after.sent.get(person.id)).toMatchObject({ threadId: `thread-${handed.delivery ?? ""}`, messageId: "" });
    expect(soonAfter(NOW)(after.sent.get(person.id)?.at)).toBe(true);
    // The next call goes on with the other draft.
    await sendNext(s, at(1), after);
    expect(calls.map(m => m.to)).toEqual([other.email]);
  });

  it("after a restart, does not take the owner's own email to the same person for the app's", async () => {
    const s = store();
    const person = seed(s);
    await crashMidSend(s);
    // A minute before, the owner sent the same subject to the same address by hand; the app's never arrived.
    const { after, calls } = restart(s, [{ to: person.email, subject: person.subject, text: person.body }]);
    expect(await sendNext(s, NOW, after)).toContain("may have gone out");
    expect(calls).toEqual([]);
    expect(s.person(person.id)?.stage).toBe("drafted");
    expect(soonAfter(NOW)(after.unsure.get(person.id)?.at)).toBe(true);
  });

  it("after a restart, leaves an email it cannot find in Sent for the owner to confirm", async () => {
    for (const [sentFolder, answer] of [
      [[], "sent"],
      [new Error("Gmail 503"), "not_sent"],
    ] as const) {
      const s = store();
      const person = seed(s);
      await crashMidSend(s);
      const { after, calls } = restart(s, sentFolder instanceof Error ? sentFolder : []);
      await sendNext(s, NOW, after);
      await sendNext(s, at(1), after);
      expect(calls).toEqual([]);
      expect(claimed(s)).toEqual([]);
      expect(s.person(person.id)?.stage).toBe("drafted");
      // The page shows it as one to check in Gmail's Sent folder, not as a plain draft.
      const unsure = unsureSends(s.db);
      const state = outreachState(s, NOW, unsure);
      const items = [state.today, state.waiting, state.checkFirst].flat().filter(i => i.person.id === person.id);
      expect(items.map(i => soonAfter(NOW)(i.unsure))).toEqual([true]);
      // The owner says what Gmail shows; either way the app does not send it.
      expect(changePerson(person.id, { unsure: answer }, s, NOW, unsure)).toBeNull();
      expect(unsure.get(person.id)).toBeNull();
      expect(s.person(person.id)?.stage).toBe(answer === "sent" ? "sent" : "drafted");
      expect(outreachState(s, NOW, unsure).today.find(i => i.person.id === person.id)?.unsure).toBeUndefined();
      await sendNext(s, at(2), after);
      expect(calls).toEqual([]);
      expect(changePerson(person.id, { unsure: "sent" }, s, NOW, unsure)).toBe("no unsure email to confirm");
    }
  });

  it("settles a claim whose draft was deleted while the app was down, and never on a new draft to the same address", async () => {
    const s = store();
    const gone = seed(s);
    const handed = await crashMidSend(s);
    // The draft went stale and was deleted some other way than the scout (which keeps it, below); a
    // new draft to the same address on the same lead then comes in, with an id of its own.
    s.db.query("DELETE FROM outreach_people WHERE id = ?").run(gone.id);
    const fresh = again(s, gone);
    expect(fresh.id).not.toBe(gone.id);
    const { after, calls } = restart(s, [handed]);
    expect(await sendNext(s, at(1), after)).toContain("whose draft is gone since; it is in the Sent folder");
    expect(claimed(s)).toEqual([]);
    expect(s.person(fresh.id)?.stage).toBe("drafted");
    expect(after.sent.get(fresh.id)).toBeNull();
    expect(after.unsure.get(fresh.id)).toBeNull();
    expect(outreachState(s, at(1), unsureSends(s.db, "after-restart")).today.find(i => i.person.id === fresh.id)?.unsure).toBeUndefined();
    // The queue goes on.
    await sendNext(s, at(2), after);
    expect(calls.map(m => m.to)).toEqual([fresh.email]);
    expect(s.person(fresh.id)?.stage).toBe("sent");
  });

  it("does not skip a new draft to an address whose refused draft was deleted", async () => {
    const s = store();
    const person = seed(s);
    await crashMidSend(s);
    const { after, calls } = restart(s, []);
    await sendNext(s, NOW, after);
    // The owner says it never went out; the stale draft is then deleted and drafted again.
    expect(changePerson(person.id, { unsure: "not_sent" }, s, NOW, unsureSends(s.db, "after-restart"))).toBeNull();
    expect(after.refused.has(person.id)).toBe(true);
    s.deleteExpiredDrafts([person.id]);
    expect(s.person(person.id)).toBeNull();
    const fresh = again(s, person);
    expect(fresh.id).not.toBe(person.id);
    expect(after.refused.has(fresh.id)).toBe(false);
    expect(nextToSend(s, at(1), after)?.person.id).toBe(fresh.id);
    await sendNext(s, at(1), after);
    expect(calls.map(m => m.to)).toEqual([fresh.email]);
    expect(s.person(fresh.id)?.stage).toBe("sent");
  });

  it("refuses to mark an email sent while it is being sent or may have gone out", async () => {
    const s = store();
    const person = seed(s);
    await crashMidSend(s);
    const sending = unsureSends(s.db, "first");
    const other = unsureSends(s.db, "after-restart");
    const itemIn = (state: ReturnType<typeof outreachState>) => state.today.find(i => i.person.id === person.id);
    // This run is sending it: the page says so rather than that the app stopped.
    expect(itemIn(outreachState(s, NOW, sending))?.sending).toBe(true);
    expect(itemIn(outreachState(s, NOW, other))?.sending).toBeUndefined();
    for (const stage of ["sent", "followed_up"]) {
      expect(changePerson(person.id, { stage }, s, NOW, sending)).toBe("this email is being sent right now; wait a minute");
      expect(changePerson(person.id, { stage }, s, NOW, other)).toContain("may have gone out");
    }
    expect(s.person(person.id)?.stage).toBe("drafted");
    // Settled as unsure after a restart: still refused until the owner answers.
    const { after } = restart(s, []);
    await sendNext(s, NOW, after);
    expect(changePerson(person.id, { stage: "sent" }, s, NOW, other)).toContain("may have gone out");
    expect(s.person(person.id)?.stage).toBe("drafted");
    expect(changePerson(person.id, { unsure: "not_sent" }, s, NOW, other)).toBeNull();
    expect(changePerson(person.id, { stage: "sent" }, s, NOW, other)).toBeNull();
    expect(s.person(person.id)?.stage).toBe("sent");
  });

  it("after a restart, paces the next email from when the left-behind one was found, not from its claim", async () => {
    for (const sentFolder of ["found", "not found"] as const) {
      const s = store();
      const person = seed(s);
      const other = seed(s);
      const handed = await crashMidSend(s);
      // Gmail took the email well after the claim, and the app stopped before it wrote when the send ended.
      const { after, calls } = restart(s, sentFolder === "found" ? [handed] : []);
      const found = new Date(NOW.getTime() + 14 * 60_000);
      await sendNext(s, found, after);
      expect(claimed(s)).toEqual([]);
      expect(s.person(person.id)?.stage).toBe(sentFolder === "found" ? "sent" : "drafted");
      // 15 minutes after the claim, but only 2 after the email was found: nothing goes out yet.
      expect(await sendNext(s, new Date(NOW.getTime() + 16 * 60_000), after)).toBeNull();
      expect(calls).toEqual([]);
      await sendNext(s, new Date(found.getTime() + 15 * 60_000 + 2000), after);
      expect(calls.map(m => m.to)).toEqual([other.email]);
    }
  });

  it("paces the next send from when the owner answered for a claim another run left open", async () => {
    const s = store();
    const person = seed(s);
    await crashMidSend(s);
    seed(s);
    // Gmail may have taken the leftover email just before the owner said it was sent.
    const answered = new Date(NOW.getTime() + 14 * 60_000);
    expect(changePerson(person.id, { unsure: "sent" }, s, answered, unsureSends(s.db, "after-restart"))).toBeNull();
    const { after, calls } = restart(s, []);
    expect(await sendNext(s, new Date(NOW.getTime() + 16 * 60_000), after)).toBeNull();
    expect(calls).toEqual([]);
  });

  it("does not delete a stale draft while its email may have gone out", async () => {
    const s = store();
    const person = seed(s);
    await crashMidSend(s);
    s.deleteExpiredDrafts([person.id]);
    expect(s.person(person.id)).not.toBeNull();
    const { after } = restart(s, []);
    await sendNext(s, at(1), after);
    expect(after.unsure.get(person.id)).not.toBeNull();
    s.deleteExpiredDrafts([person.id]);
    expect(s.person(person.id)).not.toBeNull();
    expect(changePerson(person.id, { unsure: "not_sent" }, s, at(1), unsureSends(s.db, "after-restart"))).toBeNull();
    s.deleteExpiredDrafts([person.id]);
    expect(s.person(person.id)).toBeNull();
  });

  it("shows a claim another run left open on the page, with autoSend off and outside sending hours", async () => {
    const s = store();
    const person = seed(s);
    await crashMidSend(s);
    config.outreach = { ...config.outreach, autoSend: false };
    // Weeks later the lead is stale, and the app has not looked in Gmail yet.
    const later = new Date("2026-12-26T03:00:00Z");
    const unsure = unsureSends(s.db, "after-restart");
    const state = outreachState(s, later, unsure);
    const items = [state.today, state.followUps, state.checkFirst, state.waiting, state.replied, state.done].flat().filter(i => i.person.id === person.id);
    expect(items.map(i => soonAfter(NOW)(i.unsure))).toEqual([true]);
    // The run still sending it cannot be answered for; another run's claim can.
    expect(changePerson(person.id, { unsure: "sent" }, s, later, unsureSends(s.db, "first"))).toBe("this email is being sent right now; wait a minute");
    expect(changePerson(person.id, { unsure: "not_sent" }, s, later, unsure)).toBeNull();
    expect(claimed(s)).toEqual([]);
    expect(s.person(person.id)?.stage).toBe("drafted");
    config.outreach = { ...config.outreach, autoSend: true };
    const { after, calls } = restart(s, []);
    await sendNext(s, at(1), after);
    expect(calls).toEqual([]);
  });

  it("looks in the Sent folder after a restart even with autoSend off or outside sending hours", async () => {
    for (const when of ["autoSend off", "Saturday"] as const) {
      const s = store();
      const person = seed(s);
      const handed = await crashMidSend(s);
      if (when === "autoSend off") config.outreach = { ...config.outreach, autoSend: false };
      const { after, calls } = restart(s, [handed]);
      expect(await sendNext(s, when === "Saturday" ? new Date("2026-11-21T18:00:00Z") : at(1), after)).toContain("went out before the app stopped");
      expect(calls).toEqual([]);
      expect(s.person(person.id)?.stage).toBe("sent");
      config.outreach = { ...config.outreach, autoSend: true };
    }
  });

  it("keeps 15 minutes between two emails, counted from when each was claimed and sent", async () => {
    const s = store();
    const [a, b] = [seed(s), seed(s)];
    const { d, calls } = deps(s, ok);
    await sendNext(s, NOW, d);
    expect(await sendNext(s, new Date(NOW.getTime() + 14 * 60_000), d)).toBeNull();
    expect(calls.length).toBe(1);
    await sendNext(s, at(1), d);
    expect([s.person(a.id)?.stage, s.person(b.id)?.stage]).toEqual(["sent", "sent"]);

    // A call whose bounce search takes until the next call's turn does not send right after it.
    const s2 = store();
    const old = seed(s2);
    s2.setStage(old.id, "sent", DAY);
    const [c, e] = [seed(s2), seed(s2)];
    let release = () => {};
    const gate = new Promise<void>(resolve => (release = resolve));
    let searches = 0;
    const slow = deps(s2, ok);
    slow.d.sent.set(old.id, { threadId: "t0", messageId: "<old@mail.gmail.com>" });
    slow.d.findBounce = () => (++searches === 1 ? gate.then(() => false) : Promise.resolve(false));
    const first = sendNext(s2, NOW, slow.d);
    await Bun.sleep(0);
    expect(await sendNext(s2, new Date(NOW.getTime() + 15 * 60_000), slow.d)).toContain("sent the first email");
    release();
    expect(await first).toBeNull();
    expect(slow.calls.length).toBe(1);
    expect([s2.person(c.id)?.stage, s2.person(e.id)?.stage].sort()).toEqual(["drafted", "sent"]);
  });

  it("keeps sending when the bounce search fails", async () => {
    const s = store();
    const first = seed(s);
    const second = seed(s);
    const { d } = deps(s, ok);
    d.findBounce = () => Promise.reject(new Error("Gmail 503"));
    await sendNext(s, NOW, d);
    await sendNext(s, at(1), d);
    expect([s.person(first.id)?.stage, s.person(second.id)?.stage]).toEqual(["sent", "sent"]);
  });

  it("sends no guessed address while the bounce check could not finish, and says the check failed", async () => {
    config.outreach = { ...config.outreach, guessedPerDay: 5 };
    const s = store();
    const earlier = seed(s);
    const { d } = deps(s, ok);
    await sendNext(s, NOW, d);
    expect(s.person(earlier.id)?.stage).toBe("sent");
    const guess = seed(s, "guess");
    d.findBounce = () => Promise.reject(new Error("Gmail 503"));
    expect(await checkBounces(s, at(1), d)).toEqual({ found: [], complete: false });
    expect(await sendNext(s, at(1), d)).toBeNull();
    expect(s.person(guess.id)?.stage).toBe("drafted");
    // A found address still goes out meanwhile.
    const listed = seed(s);
    await sendNext(s, at(2), d);
    expect(s.person(listed.id)?.stage).toBe("sent");
    expect(s.person(guess.id)?.stage).toBe("drafted");
    // Once the check finishes the guess goes out.
    d.findBounce = () => Promise.resolve(false);
    expect(await checkBounces(s, at(3), d)).toEqual({ found: [], complete: true });
    await sendNext(s, at(3), d);
    expect(s.person(guess.id)?.stage).toBe("sent");
  });
});

describe("outreach auto-send: unsure first emails", () => {
  const timeout: SendDeps["send"] = () => Promise.reject(new GmailSendError("timeout", true));

  it("counts an unsure first email against the day's places until the owner says it was not sent", async () => {
    config.outreach = { ...config.outreach, perDay: 1 };
    const s = store();
    const [first, next] = [seed(s), seed(s)];
    const { d, calls } = deps(s, timeout);
    expect(await sendNext(s, NOW, d)).toContain("may not have gone out");
    d.send = ok;
    expect(await sendNext(s, at(1), d)).toBeNull();
    expect(s.person(next.id)?.stage).toBe("drafted");
    // Not sent: its place is free again, and it is still never sent again on its own.
    expect(changePerson(first.id, { unsure: "not_sent" }, s, at(1), unsureSends(s.db, "first"))).toBeNull();
    await sendNext(s, at(3), d);
    expect(s.person(next.id)?.stage).toBe("sent");
    expect(s.person(first.id)?.stage).toBe("drafted");
    expect(calls.map(c => c.to)).toEqual([first.email]);
  });

  it("counts an unsure first email once after the owner confirms it was sent", async () => {
    config.outreach = { ...config.outreach, perDay: 2 };
    const s = store();
    const [first, second, third] = [seed(s), seed(s), seed(s)];
    const { d } = deps(s, timeout);
    await sendNext(s, NOW, d);
    expect(changePerson(first.id, { unsure: "sent" }, s, NOW, unsureSends(s.db, "first"))).toBeNull();
    d.send = ok;
    await sendNext(s, at(1), d);
    expect(s.person(second.id)?.stage).toBe("sent");
    expect(await sendNext(s, at(2), d)).toBeNull();
    expect(s.person(third.id)?.stage).toBe("drafted");
  });

  it("counts an unsure first email to a guessed address against the day's guesses", async () => {
    config.outreach = { ...config.outreach, guessedPerDay: 1 };
    const s = store();
    const [first, next] = [seed(s, "guess"), seed(s, "guess")];
    const { d } = deps(s, timeout);
    await sendNext(s, NOW, d);
    d.send = ok;
    expect(await sendNext(s, at(1), d)).toBeNull();
    expect(s.person(next.id)?.stage).toBe("drafted");
    expect(changePerson(first.id, { unsure: "not_sent" }, s, at(1), unsureSends(s.db, "first"))).toBeNull();
    await sendNext(s, at(3), d);
    expect(s.person(next.id)?.stage).toBe("sent");
  });

  it("counts an unsure first email to a guessed address as a guess even after the owner checks the address", async () => {
    config.outreach = { ...config.outreach, guessedPerDay: 1 };
    const s = store();
    const [first, next] = [seed(s, "guess"), seed(s, "guess")];
    const { d } = deps(s, timeout);
    await sendNext(s, NOW, d);
    // Checked while it waits for the owner: it was still a guess when it was claimed.
    s.promote(first.id);
    d.send = ok;
    expect(await sendNext(s, at(1), d)).toBeNull();
    expect(s.person(next.id)?.stage).toBe("drafted");
    expect(changePerson(first.id, { unsure: "not_sent" }, s, at(1), unsureSends(s.db, "first"))).toBeNull();
    await sendNext(s, at(3), d);
    expect(s.person(next.id)?.stage).toBe("sent");
  });

  it("keeps a guessed first email's guess for the day after the owner checks its address and then confirms it was sent", async () => {
    config.outreach = { ...config.outreach, guessedPerDay: 1 };
    const s = store();
    const [first, next] = [seed(s, "guess"), seed(s, "guess")];
    const { d, calls } = deps(s, timeout);
    await sendNext(s, NOW, d);
    s.promote(first.id);
    expect(changePerson(first.id, { unsure: "sent" }, s, at(1), unsureSends(s.db, "first"))).toBeNull();
    d.send = ok;
    expect(await sendNext(s, at(1), d)).toBeNull();
    expect(s.person(next.id)?.stage).toBe("drafted");
    expect(calls.length).toBe(1);
  });

  // A timed-out send whose unsure and refused marks were written, and whose claim could not be closed.
  function stuck(s: ReturnType<typeof store>) {
    const base = deps(s, timeout);
    const state = { failing: true, found: null as { threadId: string; messageId: string } | null };
    const d: SendDeps = {
      ...base.d,
      claims: {
        ...base.d.claims,
        drop: (...a) => {
          if (state.failing) throw new Error("database is locked");
          base.d.claims.drop(...a);
        },
      },
      findSent: () => Promise.resolve(state.found),
    };
    return { d, calls: base.calls, state };
  }

  it("records an unsure email found in Sent after its claim could not be closed, and clears its marks", async () => {
    const s = store();
    const person = seed(s);
    const { d, calls, state } = stuck(s);
    await sendNext(s, NOW, d).catch(() => null);
    expect(d.unsure.get(person.id)).not.toBeNull();
    expect(d.claims.open().length).toBe(1);
    state.failing = false;
    state.found = { threadId: "t9", messageId: "<found@mail.gmail.com>" };
    await sendNext(s, at(1), d);
    expect(d.claims.open()).toEqual([]);
    expect(s.person(person.id)?.stage).toBe("sent");
    expect(d.sent.get(person.id)?.threadId).toBe("t9");
    expect(d.unsure.get(person.id)).toBeNull();
    expect(d.refused.has(person.id)).toBe(false);
    await sendNext(s, at(3), d);
    expect(calls.length).toBe(1);
  });

  it("clears an unsure email's marks on a later call when clearing them failed partway", async () => {
    const s = store();
    const person = seed(s);
    const { d, calls, state } = stuck(s);
    await sendNext(s, NOW, d).catch(() => null);
    state.failing = false;
    state.found = { threadId: "t9", messageId: "<found@mail.gmail.com>" };
    const real = d.refused;
    let failing = true;
    d.refused = {
      ...d.refused,
      drop: id => {
        if (failing) {
          failing = false;
          throw new Error("database is locked");
        }
        real.drop(id);
      },
    };
    await sendNext(s, at(1), d);
    expect(d.claims.open().length).toBe(1);
    await sendNext(s, at(2), d);
    expect(d.claims.open()).toEqual([]);
    expect(s.person(person.id)?.stage).toBe("sent");
    expect(d.unsure.get(person.id)).toBeNull();
    expect(d.refused.has(person.id)).toBe(false);
    expect(calls.length).toBe(1);
  });

  it("records a found unsure email all at once, so a failed clear holds its follow-up until it is redone", async () => {
    const s = store();
    const person = seed(s);
    const { d, calls, state } = stuck(s);
    await sendNext(s, NOW, d).catch(() => null);
    state.failing = false;
    state.found = { threadId: "t9", messageId: "<found@mail.gmail.com>" };
    const real = d.unsure;
    d.unsure = {
      ...d.unsure,
      drop: () => {
        throw new Error("database is locked");
      },
    };
    await sendNext(s, at(1), d);
    // Refused was cleared before the unsure mark failed: both stand again, and nothing was recorded.
    expect(d.claims.open().length).toBe(1);
    expect(d.refused.has(person.id)).toBe(true);
    expect(s.person(person.id)?.stage).toBe("drafted");
    expect(d.sent.get(person.id)).toBeNull();
    // The next search times out: the claim only closes, and it still waits for the owner.
    d.unsure = real;
    state.found = null;
    await sendNext(s, at(2), d);
    expect(d.claims.open()).toEqual([]);
    expect(d.unsure.get(person.id)).not.toBeNull();
    s.setFollowUp(person.id, "Hi Sam,\nfollowing up.\nChris");
    await sendNext(s, new Date("2026-11-25T18:00:00Z"), d);
    expect(calls.length).toBe(1);
  });

  it("only closes the claim of an unsure email not found in Sent, keeping it unsure", async () => {
    const s = store();
    const person = seed(s);
    const { d, calls, state } = stuck(s);
    await sendNext(s, NOW, d).catch(() => null);
    const marked = d.unsure.get(person.id);
    state.failing = false;
    await sendNext(s, at(1), d);
    expect(d.claims.open()).toEqual([]);
    expect(s.person(person.id)?.stage).toBe("drafted");
    expect(d.unsure.get(person.id)).toEqual(marked);
    expect(d.refused.has(person.id)).toBe(true);
    await sendNext(s, at(3), d);
    expect(calls.length).toBe(1);
  });

  it("never marks an email unsure again, or records it, after the owner answered for it while its claim was open", async () => {
    for (const answer of ["sent", "not_sent"] as const) {
      const s = store();
      const person = seed(s);
      const { d, calls, state } = stuck(s);
      await sendNext(s, NOW, d).catch(() => null);
      expect(changePerson(person.id, { unsure: answer }, s, at(1), unsureSends(s.db, "first"))).toBeNull();
      expect(d.claims.open()).toEqual([]);
      state.failing = false;
      state.found = answer === "sent" ? { threadId: "t9", messageId: "<found@mail.gmail.com>" } : null;
      await sendNext(s, at(2), d);
      expect(d.unsure.get(person.id)).toBeNull();
      expect(s.person(person.id)?.stage).toBe(answer === "sent" ? "sent" : "drafted");
      expect(d.refused.has(person.id)).toBe(true);
      await sendNext(s, at(4), d);
      expect(calls.length).toBe(1);
    }
  });
});

describe("outreach auto-send: no access token", () => {
  it("tries an email again later when no access token could be had, still SEND_GAP_MS apart", async () => {
    const s = store();
    const person = seed(s);
    let send: SendDeps["send"] = () => Promise.reject(new GmailSendError("Google token error: timed out", false, true));
    const { d, calls, refused } = deps(s, m => send(m));
    expect(await sendNext(s, NOW, d)).toContain("trying again later");
    expect(refused.has(person.id)).toBe(false);
    expect(d.unsure.get(person.id)).toBeNull();
    expect(d.claims.open()).toEqual([]);
    expect(s.person(person.id)?.stage).toBe("drafted");
    // Google still failing does not send the loop round faster than one try every SEND_GAP_MS.
    expect(await sendNext(s, new Date(NOW.getTime() + 5 * 60_000), d)).toBeNull();
    expect(calls.length).toBe(1);
    send = ok;
    await sendNext(s, at(1), d);
    expect(s.person(person.id)?.stage).toBe("sent");
    expect(calls.length).toBe(2);
  });

  it("tries an email again when closing its claim failed after no access token could be had", async () => {
    const s = store();
    const person = seed(s);
    let send: SendDeps["send"] = () => Promise.reject(new GmailSendError("Google token error: timed out", false, true));
    const base = deps(s, m => send(m));
    let failing = true;
    const d: SendDeps = {
      ...base.d,
      claims: {
        ...base.d.claims,
        drop: (...a) => {
          if (failing) throw new Error("database is locked");
          base.d.claims.drop(...a);
        },
      },
    };
    await sendNext(s, NOW, d).catch(() => null);
    expect(d.claims.open().length).toBe(1);
    failing = false;
    send = ok;
    // Closed as a send that never went out: not refused, not unsure, and tried again SEND_GAP_MS on.
    expect(await sendNext(s, new Date(NOW.getTime() + 5 * 60_000), d)).toBeNull();
    expect(d.claims.open()).toEqual([]);
    expect(d.refused.has(person.id)).toBe(false);
    expect(d.unsure.get(person.id)).toBeNull();
    expect(base.calls.length).toBe(1);
    await sendNext(s, at(1), d);
    expect(s.person(person.id)?.stage).toBe("sent");
    expect(base.calls.length).toBe(2);
  });

  it("still never tries again an email Gmail refused after the request went out", async () => {
    const s = store();
    const person = seed(s);
    const { d } = deps(s, () => Promise.reject(new GmailSendError("Gmail send rejected (400)", false)));
    expect(await sendNext(s, NOW, d)).toContain("left for you on the page");
    expect(d.refused.has(person.id)).toBe(true);
  });
});

// Another person at the same lead (the same company), at another address.
function colleague(s: ReturnType<typeof store>, p: Person) {
  const { lead_id, role, profile_url, email_source, email_confidence, subject, body, drafted_on } = p;
  const person = s.addPerson({
    lead_id,
    name: "Kim Park",
    role,
    profile_url,
    email: `kim${++n}@acme.com`,
    email_source,
    email_confidence,
    subject,
    body,
    drafted_on,
  });
  if (!person) throw new Error("no colleague");
  return person;
}

describe("outreach auto-send: batch 13A", () => {
  it("asks the owner whether a copied draft went out once its hold ends, instead of sending it", async () => {
    const s = store();
    const top = seed(s);
    const { d, calls } = deps(s, ok);
    const unsure = unsureSends(s.db, "first");
    expect(changePerson(top.id, { hold: true, from: "drafted" }, s, NOW, unsure)).toBeNull();
    const later = new Date(NOW.getTime() + 11 * 60_000);
    expect(nextToSend(s, later, d)).toBeNull();
    expect(await sendNext(s, later, d)).toContain("copied");
    expect(calls).toEqual([]);
    expect(d.unsure.get(top.id)?.at).toBe(NOW.toISOString());
    expect(outreachState(s, later, unsure).today.find(i => i.person.id === top.id)?.unsure).toBe(NOW.toISOString());
    // The owner says it went out by hand: sent since the copy, and never sent by the app.
    expect(changePerson(top.id, { unsure: "sent" }, s, later, unsure)).toBeNull();
    expect(s.person(top.id)?.stage).toBe("sent");
    expect(unsure.sentByHand(top.id)).toBe(NOW.toISOString());
    expect(await sendNext(s, at(2), d)).toBeNull();
    expect(calls).toEqual([]);
  });

  it.each(["sent", "not_sent"] as const)("asks about a copied follow-up and honors %s", async answer => {
    const s = store();
    const p = seed(s);
    const { d, calls, sent } = deps(s, ok);
    const unsure = unsureSends(s.db, "first");
    expect(changePerson(p.id, { hold: true, from: "drafted" }, s, new Date("2026-11-10T18:00:00Z"), unsure)).toBeNull();
    s.setStage(p.id, "sent", "2026-11-10");
    s.setFollowUp(p.id, "Following up, Sam.");
    sent.set(p.id, { threadId: "t1", messageId: "<m1@example.com>", at: "2026-11-10T18:01:00Z" });
    expect(nextToSend(s, NOW, d)?.followUp).toBe(true);
    expect(changePerson(p.id, { hold: true, from: "sent" }, s, NOW, unsure)).toBeNull();
    expect(nextToSend(s, NOW, d)).toBeNull();
    const later = at(1);
    expect(nextToSend(s, later, d)).toBeNull();
    expect(await sendNext(s, later, d)).toContain("copied the follow-up");
    expect(calls).toEqual([]);
    expect(d.unsure.get(p.id)).toMatchObject({ at: NOW.toISOString(), followUp: true });
    expect(outreachState(s, later, unsure).followUps.find(i => i.person.id === p.id)).toMatchObject({ copied: true, unsure: NOW.toISOString() });
    expect(changePerson(p.id, { unsure: answer }, s, later, unsure)).toBeNull();
    expect(d.unsure.get(p.id)).toBeNull();
    expect(unsure.copiedAt(p.id, true)).toBeNull();
    if (answer === "not_sent") {
      expect(s.person(p.id)?.stage).toBe("sent");
      expect(await sendNext(s, at(2), d)).toContain("sent the follow-up");
    }
    expect(s.person(p.id)?.stage).toBe("followed_up");
    expect(calls).toHaveLength(answer === "sent" ? 0 : 1);
  });

  it("asks about a copied follow-up after the owner confirmed sending the first email by hand", async () => {
    const s = store();
    const p = seed(s);
    const { d, calls } = deps(s, ok);
    const unsure = unsureSends(s.db, "first");
    expect(changePerson(p.id, { hold: true, from: "drafted" }, s, NOW, unsure)).toBeNull();
    expect(await sendNext(s, at(1), d)).toContain("copied the first email");
    expect(changePerson(p.id, { unsure: "sent" }, s, at(1), unsure)).toBeNull();
    expect(d.refused.has(p.id)).toBe(true);

    const copy = new Date("2026-11-25T18:00:00Z");
    const later = new Date("2026-11-25T18:16:00Z");
    s.setFollowUp(p.id, "Following up, Sam.");
    expect(changePerson(p.id, { hold: true, from: "sent" }, s, copy, unsure)).toBeNull();
    expect(await sendNext(s, later, d)).toContain("copied the follow-up");
    expect(outreachState(s, later, unsure).followUps[0]).toMatchObject({ copied: true, unsure: copy.toISOString() });
    expect(changePerson(p.id, { unsure: "sent" }, s, later, unsure)).toBeNull();
    expect(s.person(p.id)?.stage).toBe("followed_up");
    expect(calls).toEqual([]);
  });

  it("keeps the stage the owner set while a follow-up was on its way", async () => {
    const s = store();
    const p = seed(s);
    s.setStage(p.id, "sent", "2026-11-10");
    s.setFollowUp(p.id, "Hi Sam,\nfollowing up.\nChris");
    const { d } = deps(s, m => {
      expect(changePerson(p.id, { stage: "replied" }, s, NOW, unsureSends(s.db, "first"))).toBeNull();
      return ok(m);
    });
    d.sent.set(p.id, { threadId: "t9", messageId: "<first@mail.gmail.com>" });
    expect(await sendNext(s, NOW, d)).toContain("sent the follow-up");
    expect(s.person(p.id)?.stage).toBe("replied");
  });

  it("keeps the stage the owner set while a first email was on its way", async () => {
    const s = store();
    const p = seed(s);
    const { d } = deps(s, m => {
      expect(changePerson(p.id, { stage: "closed" }, s, NOW, unsureSends(s.db, "first"))).toBeNull();
      return ok(m);
    });
    expect(await sendNext(s, NOW, d)).toContain("sent the first email");
    expect(s.person(p.id)?.stage).toBe("closed");
    expect(d.sent.get(p.id)?.threadId).toBe("t1");
  });

  it("counts only a bounce that came after the email went out", async () => {
    const s = store();
    const p = seed(s);
    const { d } = deps(s, ok);
    await sendNext(s, NOW, d);
    // A bounce from an email sent by hand earlier in the week; the old search found it whatever its time.
    let bounceAt = new Date(NOW.getTime() - 2 * 86_400_000);
    d.findBounce = (_email, since) => Promise.resolve(since === undefined || bounceAt.getTime() >= since.getTime());
    expect(await checkBounces(s, at(1), d)).toEqual({ found: [], complete: true });
    expect(s.person(p.id)?.stage).toBe("sent");
    bounceAt = new Date(NOW.getTime() + 5 * 60_000);
    expect((await checkBounces(s, at(1), d)).found.length).toBe(1);
    expect(s.person(p.id)?.stage).toBe("closed");
    expect(bounceQuery("sam@example.com", new Date("2026-11-18T18:00:00Z"))).toBe(
      `from:(mailer-daemon OR postmaster) after:${Date.parse("2026-11-18T18:00:00Z") / 1000 - 60} "sam@example.com"`,
    );
  });

  it("keeps a company's other drafts waiting while its first email's outcome is unsure", async () => {
    const s = store();
    const first = seed(s);
    const second = colleague(s, first);
    const unsure = unsureSends(s.db, "first");
    const { d, calls } = deps(s, m => (m.to === first.email ? Promise.reject(new GmailSendError("timeout", true)) : ok(m)));
    expect(await sendNext(s, NOW, d)).toContain("may not have gone out");
    expect(nextToSend(s, at(1), d)).toBeNull();
    expect(await sendNext(s, at(1), d)).toBeNull();
    // It did not go out: the company is free again.
    expect(changePerson(first.id, { unsure: "not_sent" }, s, at(1), unsure)).toBeNull();
    await sendNext(s, at(2), d);
    expect(calls.map(c => c.to)).toEqual([first.email, second.email]);
  });
});

describe("outreach auto-send: batch 13 round 2", () => {
  it("sends a copied draft the owner says did not go out, and does not ask again", async () => {
    const s = store();
    const top = seed(s);
    const { d, calls } = deps(s, ok);
    const unsure = unsureSends(s.db, "first");
    expect(changePerson(top.id, { hold: true, from: "drafted" }, s, NOW, unsure)).toBeNull();
    const later = new Date(NOW.getTime() + 11 * 60_000);
    expect(await sendNext(s, later, d)).toContain("copied");
    const item = outreachState(s, later, unsure).today.find(i => i.person.id === top.id);
    expect(item?.copied).toBe(true);
    expect(changePerson(top.id, { unsure: "not_sent" }, s, later, unsure)).toBeNull();
    expect(d.refused.has(top.id)).toBe(false);
    expect(unsure.copiedAt(top.id)).toBeNull();
    expect(await sendNext(s, at(2), d)).toContain("sent the first email");
    expect(calls.map(c => c.to)).toEqual([top.email]);
    expect(d.unsure.get(top.id)).toBeNull();
    expect(s.person(top.id)?.stage).toBe("sent");
  });

  it("keeps an interrupted send refused when the owner says it did not go out", async () => {
    const s = store();
    const top = seed(s);
    const unsure = unsureSends(s.db, "first");
    const { d, calls } = deps(s, () => Promise.reject(new GmailSendError("timeout", true)));
    expect(await sendNext(s, NOW, d)).toContain("may not have gone out");
    expect(outreachState(s, NOW, unsure).today.find(i => i.person.id === top.id)?.copied).toBeUndefined();
    expect(changePerson(top.id, { unsure: "not_sent" }, s, NOW, unsure)).toBeNull();
    expect(d.refused.has(top.id)).toBe(true);
    expect(await sendNext(s, at(2), d)).toBeNull();
    expect(calls.length).toBe(1);
  });

  it("records a first email that went out though the owner closed it meanwhile", async () => {
    config.outreach = { ...saved, autoSend: true, perDay: 2, followUpDays: 5, guessedPerDay: 0 };
    const s = store();
    const p = seed(s);
    const c = colleague(s, p);
    const other = seed(s);
    const { d, calls } = deps(s, m => {
      if (m.to === p.email) expect(changePerson(p.id, { stage: "closed" }, s, NOW, unsureSends(s.db, "first"))).toBeNull();
      return ok(m);
    });
    expect(await sendNext(s, NOW, d)).toContain("kept the stage you set meanwhile");
    expect(s.person(p.id)?.stage).toBe("closed");
    expect(s.person(p.id)?.sent_on).toBe(DAY);
    // The company waits, and the day's places count it: one more goes out, to another company, then none.
    await sendNext(s, at(1), d);
    await sendNext(s, at(2), d);
    expect(calls.map(m => m.to)).toEqual([p.email, other.email]);
    expect(s.person(c.id)?.stage).toBe("drafted");
  });

  it("records the day of a follow-up that went out though the owner marked a reply meanwhile", async () => {
    const s = store();
    const p = seed(s);
    s.setStage(p.id, "sent", "2026-11-10");
    s.setFollowUp(p.id, "Hi Sam,\nfollowing up.\nChris");
    const { d } = deps(s, m => {
      expect(changePerson(p.id, { stage: "replied" }, s, NOW, unsureSends(s.db, "first"))).toBeNull();
      return ok(m);
    });
    d.sent.set(p.id, { threadId: "t9", messageId: "<first@mail.gmail.com>" });
    await sendNext(s, NOW, d);
    expect(s.person(p.id)?.stage).toBe("replied");
    expect(s.person(p.id)?.followed_up_on).toBe(DAY);
  });

  it("counts only a bounce received after the send, and searches the week for a bad time", async () => {
    const sentAt = new Date("2026-11-18T18:00:00Z");
    const box = (ms: number) => () => Promise.resolve([{ receivedMs: ms }]);
    expect(await findBounceWith(box(sentAt.getTime() - 30_000), "sam@example.com", sentAt)).toBe(false);
    expect(await findBounceWith(box(sentAt.getTime() + 30_000), "sam@example.com", sentAt)).toBe(true);
    expect(await findBounceWith(box(sentAt.getTime() - 30_000), "sam@example.com", new Date("nope"))).toBe(true);
    expect(bounceQuery("sam@example.com", new Date("nope"))).toBe(`from:(mailer-daemon OR postmaster) newer_than:7d "sam@example.com"`);
  });
});

describe("a bounce that beats the send call's answer", () => {
  it("is looked for from when the send started", async () => {
    const s = store();
    const person = seed(s);
    const { d, sent } = deps(s, async message => {
      await Bun.sleep(40);
      return ok(message);
    });
    await sendNext(s, NOW, d);
    let since: Date | undefined;
    d.findBounce = (_email, from) => {
      since = from;
      return Promise.resolve(false);
    };
    await checkBounces(s, NOW, d);
    expect(since?.getTime()).toBeLessThanOrEqual(Date.parse(sent.get(person.id)?.at ?? "") - 30);
  });
});

describe("a follow-up to someone who answered since the last mail check", () => {
  // Someone the app wrote to on the 10th, whose follow-up is due and drafted, in thread t<id>.
  const due = (s: ReturnType<typeof store>, d: SendDeps) => {
    const p = seed(s);
    s.setStage(p.id, "sent", "2026-11-10");
    s.setFollowUp(p.id, "Following up.");
    d.sent.set(p.id, { threadId: `t${p.id}`, messageId: "<first@mail.gmail.com>", at: "2026-11-10T18:00:00Z" });
    return p;
  };
  // A mailbox where each of `threads` holds an answer from another address.
  const box = (d: SendDeps, threads: ReadonlySet<string>): MailCheck => ({
    connected: () => true,
    search: () => Promise.resolve([]),
    thread: id => Promise.resolve(threads.has(id) ? [{ id: `m-${id}`, thread: id, subject: "Re: hi", receivedMs: NOW.getTime() - 60_000 }] : []),
    sent: id => d.sent.get(id),
  });

  it("goes to nobody who answered, from any address, and to the next one due", async () => {
    const s = store();
    const { d, calls } = deps(s, ok);
    const [answered, quiet] = [due(s, d), due(s, d)];
    const mail = box(d, new Set([`t${answered.id}`]));
    d.checkReplies = (st, p) => syncOutreachMail(st, mail, p);
    expect(await sendNext(s, NOW, d)).toContain("sent the follow-up");
    expect(calls.map(c => c.to)).toEqual([quiet.email]);
    expect(s.person(answered.id)?.stage).toBe("replied");
    expect(s.person(quiet.id)?.stage).toBe("followed_up");
  });

  it("does not go out while the mailbox cannot be searched, and a first email goes instead", async () => {
    const s = store();
    const { d, calls } = deps(s, ok);
    const waiting = due(s, d);
    d.checkReplies = () => Promise.reject(new Error("Gmail API 503"));
    expect(await sendNext(s, NOW, d)).toBeNull();
    expect(calls).toEqual([]);
    const draft = seed(s);
    expect(await sendNext(s, NOW, d)).toContain("sent the first email");
    expect(calls.map(c => c.to)).toEqual([draft.email]);
    expect(s.person(waiting.id)?.stage).toBe("sent");
    expect(d.refused.has(waiting.id)).toBe(false);
  });
});

describe("a notice that an email is delayed", () => {
  it("is not a bounce, and the failure that may follow it is", async () => {
    const box =
      (...mail: { subject: string; snippet?: string }[]) =>
      () =>
        Promise.resolve(mail);
    for (const subject of [
      "Delivery Status Notification (Delay)",
      "Delivery delayed: Summer 2027 internship",
      "Delayed Mail (still being retried)",
      "Warning: could not send message for past 4 hours",
    ]) {
      expect(await findBounceWith(box({ subject }), "sam@example.com")).toBe(false);
      expect(await findBounceWith(box({ subject: "Delivery Status Notification (Failure)" }, { subject }), "sam@example.com")).toBe(true);
    }
    expect(await findBounceWith(box({ subject: "Mail notice", snippet: "Gmail will retry for 46 more hours." }), "sam@example.com")).toBe(false);
    // A bounce that quotes the email's own subject is one, whatever that subject says.
    expect(await findBounceWith(box({ subject: "Undeliverable: Delivery delayed: a question" }), "sam@example.com")).toBe(true);
  });
});

describe("a draft the owner copied to send by hand", () => {
  it("is kept, and stays on the page, when its lead goes stale before he marks it sent", () => {
    const s = store();
    const [copied, untouched] = [seed(s), seed(s)];
    const unsure = unsureSends(s.db, "first");
    expect(changePerson(copied.id, { hold: true, from: "drafted" }, s, NOW, unsure)).toBeNull();
    s.deleteExpiredDrafts([copied.id, untouched.id]);
    expect(s.people().map(p => p.id)).toEqual([copied.id]);
    const later = new Date("2026-12-18T18:00:00Z");
    expect(outreachState(s, later, unsure).waiting.map(i => i.person.id)).toEqual([copied.id]);
    // Marked sent, it counts from when he copied it.
    expect(changePerson(copied.id, { stage: "sent" }, s, later, unsure)).toBeNull();
    expect(unsure.sentByHand(copied.id)).toBe(NOW.toISOString());
    // One he put back to drafted goes with its lead like any other.
    s.setStage(copied.id, "drafted", DAY);
    s.deleteExpiredDrafts([copied.id]);
    expect(s.people()).toEqual([]);
  });

  it("leaves the page when he drops the company", () => {
    const s = store();
    const p = seed(s);
    const unsure = unsureSends(s.db, "first");
    changePerson(p.id, { hold: true, from: "drafted" }, s, NOW, unsure);
    s.setLeadStatus(p.lead_id, "dropped");
    expect(outreachState(s, NOW, unsure).waiting).toEqual([]);
  });
});
