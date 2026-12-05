// Early outreach's automatic sending (outreach.autoSend), from the connected Gmail mailbox. One email a
// call, so the scheduler spreads them out, and only on weekdays from 8 AM to 6 PM in the owner's time zone.
// A first email goes to an address that was found (a public page or Hunter.io) or that the owner marked
// checked on the page, and to at most outreach.guessedPerDay guessed ones a day. A follow-up goes only to
// someone whose first email the app sent itself, as a reply in that thread. A send whose outcome is unknown
// counts as sent, so nobody gets the same email twice; a refused one is not tried again. Before each send the
// mailbox is searched for bounces of the last week's emails: a bounced address is closed, and after
// GUESS_BOUNCE_LIMIT guessed addresses bounce within 30 days no more guesses go out, since bounces are what
// get a sender's mail marked as spam. Each send is first claimed in the database, with a delivery token
// the email carries in its headers, and no claim is taken while another is open, so at most one email is
// on its way at a time. A claim another run left behind is an email whose outcome never reached the
// database: it is looked for in the Sent folder by its token and, when not found there, marked unsure, for
// the owner to check in Gmail and confirm on the page (src/outreach-leads-api.ts).
import { db, kvOn, logEvent } from "./db";
import * as gmail from "./gmail";
import type { OutreachStore, Person } from "./leads";
import { followUpsDue, todayList } from "./outreach-plan";
import { leadsStore, outreachSettings, outreachTimeZone } from "./outreach-scout";
import { dayIn } from "./referral-plan";

export interface SentRecord {
  threadId: string;
  messageId: string;
}
// A send handed to Gmail whose outcome is not in the database yet, and the run of the app that made it.
export interface SendClaim {
  run: string;
  at: string;
  to: string;
  subject: string;
  followUp: boolean;
  delivery: string; // in the email's headers, so the Sent folder can be searched for this very email
}
export interface SendDeps {
  send: typeof gmail.sendOutreach;
  run: string;
  // Taking a claim fails while any claim is open, this person's or another's.
  claims: { take(id: number, c: SendClaim): boolean; get(id: number): SendClaim | null; drop(id: number): void };
  // The email a claim sent, when the Sent folder holds it.
  findSent(c: SendClaim): Promise<SentRecord | null>;
  // What the app sent to each person, and who it gave up on, kept in the kv table.
  sent: { get(id: number): SentRecord | null; set(id: number, r: SentRecord): void };
  refused: { has(id: number): boolean; add(id: number): void };
  // Sends that may have gone out, for the owner to confirm (outreach.unsure.<id>).
  unsure: { get(id: number): SendClaim | null; add(id: number, c: SendClaim): void };
  // When each address bounced (an ISO time), and whether the mailbox holds a bounce for one.
  bounced: { at(id: number): string | null; add(id: number, at: string): void };
  findBounce(email: string): Promise<boolean>;
}

export const GUESS_BOUNCE_LIMIT = 2;
const DAY_MS = 86_400_000;

type Database = typeof db;

// This process: a claim from any other run was left by an app that stopped mid-send.
const RUN = crypto.randomUUID();

const kvOf = (database: Database) => {
  const kv = kvOn(database);
  return { ...kv, json: (key: string): unknown => JSON.parse(kv.get(key) ?? "null") };
};

// The sends that may have gone out, until the owner says on the page whether they did.
export const unsureSends = (database: Database = db) => {
  const kv = kvOf(database);
  return {
    get: (id: number) => kv.json(`outreach.unsure.${id}`) as SendClaim | null,
    add: (id: number, c: SendClaim) => kv.set(`outreach.unsure.${id}`, JSON.stringify(c)),
    drop: (id: number) => kv.drop(`outreach.unsure.${id}`),
  };
};

// The deps kept in a database's kv table, and the connected mailbox.
export const storedDeps = (database: Database = db, run: string = RUN): SendDeps => {
  const { get, set, drop, claim, json } = kvOf(database);
  return {
    send: gmail.sendOutreach,
    run,
    claims: {
      take: (id, c) => claim("outreach.sending.", `outreach.sending.${id}`, JSON.stringify(c)),
      get: id => json(`outreach.sending.${id}`) as SendClaim | null,
      drop: id => drop(`outreach.sending.${id}`),
    },
    findSent: c => gmail.findSentOutreach(c.delivery, c.to, new Date(c.at)),
    sent: { get: id => json(`outreach.sent.${id}`) as SentRecord | null, set: (id, r) => set(`outreach.sent.${id}`, JSON.stringify(r)) },
    refused: { has: id => get(`outreach.refused.${id}`) !== null, add: id => set(`outreach.refused.${id}`, new Date().toISOString()) },
    unsure: unsureSends(database),
    bounced: { at: id => get(`outreach.bounced.${id}`), add: (id, at) => set(`outreach.bounced.${id}`, at) },
    findBounce: async email => (await gmail.search(`from:(mailer-daemon OR postmaster) newer_than:7d "${email}"`, 1)).length > 0,
  };
};

// Guessed addresses that bounced in the 30 days before now.
const guessBounces = (people: readonly Person[], now: Date, deps: Pick<SendDeps, "bounced">): number => {
  const since = new Date(now.getTime() - 30 * DAY_MS).toISOString();
  return people.filter(p => p.email_source === "guess" && (deps.bounced.at(p.id) ?? "") >= since).length;
};

// How many more guessed addresses today may be sent to: none once GUESS_BOUNCE_LIMIT of them bounced.
export function guessesLeft(people: readonly Person[], now: Date, deps: Pick<SendDeps, "bounced">): number {
  if (guessBounces(people, now, deps) >= GUESS_BOUNCE_LIMIT) return 0;
  const day = dayIn(outreachTimeZone(), now);
  const today = people.filter(p => p.email_source === "guess" && p.promoted !== 1 && p.sent_on === day).length;
  return Math.max(0, outreachSettings().guessedPerDay - today);
}

// Searches the mailbox for bounces of the emails the app sent in the last week, and closes each address
// that bounced. What it found, for the log; a failed search is left for the next call.
export async function checkBounces(store: OutreachStore, now: Date, deps: SendDeps): Promise<string[]> {
  const since = dayIn(outreachTimeZone(), new Date(now.getTime() - 7 * DAY_MS));
  const recent = store
    .people()
    .filter(p => (p.stage === "sent" || p.stage === "followed_up") && (p.sent_on ?? "") >= since && deps.sent.get(p.id) && !deps.bounced.at(p.id));
  const found: string[] = [];
  for (const person of recent) {
    try {
      if (!(await deps.findBounce(person.email))) continue;
    } catch {
      return found;
    }
    deps.bounced.add(person.id, now.toISOString());
    store.setStage(person.id, "closed", dayIn(outreachTimeZone(), now));
    const paused =
      person.email_source === "guess" && guessBounces(store.people(), now, deps) === GUESS_BOUNCE_LIMIT
        ? `; ${GUESS_BOUNCE_LIMIT} guessed addresses bounced in 30 days, so no more guesses go out until you check them on the page`
        : "";
    const what = `Outreach: the email to ${person.name} at ${store.lead(person.lead_id)?.company ?? "?"} (${person.email}) bounced; closed${paused}`;
    logEvent("error", what);
    found.push(what);
  }
  return found;
}

// Weekdays, 8:00 to 17:59, in the owner's time zone.
export function sendingHours(now: Date, timeZone: string): boolean {
  const parts = new Intl.DateTimeFormat("en-US", { timeZone, weekday: "short", hour: "numeric", hourCycle: "h23" }).formatToParts(now);
  const weekday = parts.find(p => p.type === "weekday")?.value ?? "";
  const hour = Number(parts.find(p => p.type === "hour")?.value ?? -1);
  return !["Sat", "Sun"].includes(weekday) && hour >= 8 && hour < 18;
}

// The next email to send: a follow-up that fell due, else the day's first draft it may send.
export function nextToSend(
  store: OutreachStore,
  now: Date,
  deps: Pick<SendDeps, "sent" | "refused" | "bounced" | "claims">,
): { person: Person; followUp: boolean } | null {
  const s = outreachSettings();
  const tz = outreachTimeZone();
  const people = store.people();
  const followUp = followUpsDue(people, dayIn(tz, now), s.followUpDays).find(
    p => !!p.followup_body?.trim() && deps.sent.get(p.id) && !deps.refused.has(p.id) && !deps.claims.get(p.id),
  );
  if (followUp) return { person: followUp, followUp: true };
  const guesses = guessesLeft(people, now, deps);
  const first = todayList(people, store.leads(), s.perDay, now, tz, s.resuggestDays, guesses > 0).find(
    p => (p.email_source !== "guess" || p.promoted === 1 || guesses > 0) && !deps.refused.has(p.id) && !deps.claims.get(p.id),
  );
  return first ? { person: first, followUp: false } : null;
}

// Settles the sends another run claimed and never recorded: one found in the Sent folder by its delivery
// token counts as sent, and one not found, or when the search fails, is marked unsure for the owner to
// confirm. Never sends it again.
async function settleClaims(store: OutreachStore, deps: SendDeps): Promise<string[]> {
  const done: string[] = [];
  for (const person of store.people()) {
    const claim = deps.claims.get(person.id);
    if (!claim || claim.run === deps.run) continue;
    const what = claim.followUp ? "follow-up" : "first email";
    const who = `${person.name} at ${store.lead(person.lead_id)?.company ?? "?"} (${claim.to})`;
    let found: SentRecord | null = null;
    let why = "not in the Sent folder";
    try {
      found = await deps.findSent(claim);
    } catch (error) {
      why = `could not search the Sent folder: ${error instanceof Error ? error.message : String(error)}`;
    }
    if (found) {
      if (!claim.followUp) deps.sent.set(person.id, found);
      store.setStage(person.id, claim.followUp ? "followed_up" : "sent", dayIn(outreachTimeZone(), new Date(claim.at)));
      const line = `Outreach: the ${what} to ${who} went out before the app stopped; marked sent`;
      logEvent("system", line);
      done.push(line);
    } else {
      deps.refused.add(person.id);
      deps.unsure.add(person.id, claim);
      const line = `Outreach: the app stopped while sending the ${what} to ${who}, and it is ${why}; it may have gone out, so it is not sent again: check Gmail's Sent folder and confirm on the page`;
      logEvent("error", line);
      done.push(line);
    }
    deps.claims.drop(person.id);
  }
  return done;
}

// Sends at most one email. What happened, for the log, or null when there was nothing to send.
export async function sendNext(store: OutreachStore = leadsStore, now = new Date(), deps: SendDeps = storedDeps()): Promise<string | null> {
  if (!outreachSettings().autoSend || !sendingHours(now, outreachTimeZone())) return null;
  const settled = await settleClaims(store, deps);
  if (settled.length) return settled.join("\n");
  await checkBounces(store, now, deps);
  const next = nextToSend(store, now, deps);
  if (!next) return null;
  const { person, followUp } = next;
  const lead = store.lead(person.lead_id);
  const who = `${person.name} at ${lead?.company ?? "?"}`;
  const day = dayIn(outreachTimeZone(), now);
  const thread = followUp ? deps.sent.get(person.id) : null;
  const subject = followUp ? `Re: ${person.subject}` : person.subject;
  const delivery = `outreach-${crypto.randomUUID()}`;
  if (!deps.claims.take(person.id, { run: deps.run, at: now.toISOString(), to: person.email, subject, followUp, delivery })) return null;
  try {
    const sent = await deps.send({
      to: person.email,
      subject,
      text: followUp ? (person.followup_body ?? "") : person.body,
      ...(thread ? { thread } : {}),
      delivery,
    });
    if (!followUp) deps.sent.set(person.id, { threadId: sent.threadId, messageId: sent.messageId });
    store.setStage(person.id, followUp ? "followed_up" : "sent", day);
    const what = `Outreach: sent the ${followUp ? "follow-up" : "first email"} to ${who} (${person.email})`;
    logEvent("system", what);
    return what;
  } catch (error) {
    if (error instanceof gmail.GmailSendError && error.ambiguous) {
      store.setStage(person.id, followUp ? "followed_up" : "sent", day);
      const what = `Outreach: the ${followUp ? "follow-up" : "first email"} to ${who} may not have gone out (${error.message}); counted as sent so it is not sent twice`;
      logEvent("error", what);
      return what;
    }
    deps.refused.add(person.id);
    const what = `Outreach: could not send to ${who} (${error instanceof Error ? error.message : String(error)}); left for you on the page`;
    logEvent("error", what);
    return what;
  } finally {
    deps.claims.drop(person.id);
  }
}
