// Early outreach's automatic sending (outreach.autoSend), from the connected Gmail mailbox. One email a
// call, so the scheduler spreads them out, and only on weekdays from 8 AM to 6 PM in the owner's time zone.
// A first email goes to an address that was found (a public page or Hunter.io) or that the owner marked
// checked on the page, and to at most outreach.guessedPerDay guessed ones a day. A follow-up goes only to
// someone whose first email the app sent itself, as a reply in that thread, and only once the mailbox was
// just searched for their answer; while that search fails, none goes out. A send whose outcome is unknown
// is marked unsure for the owner to confirm and never sent again; a refused one is not tried again. Before each send the
// mailbox is searched for bounces of the last week's emails: a bounced address is closed, and after
// GUESS_BOUNCE_LIMIT guessed addresses bounce within 30 days no more guesses go out, since bounces are what
// get a sender's mail marked as spam; while that search fails, no guess goes out either. Each send is first claimed in the database, with a delivery token
// the email carries in its headers, and no claim is taken while another is open or within SEND_GAP_MS of
// the last one's claim or end, so at most one email is on its way at a time and they go out 15 minutes
// apart. A claim another run left behind is an email whose outcome never reached the database: it is
// looked for in the Sent folder by its token and, when not found there, marked unsure, for the owner to
// check in Gmail and confirm on the page (src/outreach-leads-api.ts), which shows it from the moment the
// app restarts. A person with an open claim or an unsure email is not deleted (leads.ts), and is not marked
// sent by hand until the owner answers for it. A claim names its person by id, lead and address, and a
// person's id is never handed to another (schema.ts), so neither a claim nor what the kv table keeps under
// an id ever lands on someone else. A left-behind claim, once settled, paces the next send from then, since
// Gmail may have taken the email long after it was claimed.
import { db, kvOn, logEvent } from "./db";
import * as gmail from "./gmail";
import type { OutreachStore, Person } from "./leads";
import { followUpsDue, todayList } from "./outreach-plan";
import { mailbox, syncOutreachMail } from "./outreach-leads-api";
import { leadsStore, outreachSettings, outreachTimeZone } from "./outreach-scout";
import { dayIn } from "./referral-plan";

export interface SentRecord {
  threadId: string;
  messageId: string;
  at?: string; // when the app sent it; records from before this was kept have none
  startedAt?: string; // when the send began: a bounce may arrive before the send call answers
}
// A send handed to Gmail whose outcome is not in the database yet, and the run of the app that made it.
export interface SendClaim {
  run: string;
  at: string; // when it was claimed
  person: number;
  lead: number;
  to: string;
  subject: string;
  followUp: boolean;
  delivery: string; // in the email's headers, so the Sent folder can be searched for this very email
  // A first email to a guessed address the owner had not checked when it was claimed: an unsure one holds
  // one of the day's guesses even if the address is checked meanwhile. Claims from before this have none.
  guess?: boolean;
  // Set when Gmail took the email but the database could not record it: the claim stays open until it is.
  sent?: SentRecord;
}
export interface SendDeps {
  send: typeof gmail.sendOutreach;
  run: string;
  // Taking a claim fails while any claim is open, within SEND_GAP_MS of the last claim or send, or when
  // its person is gone. `drop` with the time a send ended paces the next one from then, unless a later
  // time paces it already; with `before`, the last send before this claim, the claim sent nothing and
  // the next one is paced from `before` again.
  claims: {
    take(c: SendClaim): boolean;
    open(): SendClaim[];
    last(): string | null;
    drop(c: SendClaim, ended?: Date, before?: string | null): void;
    // Keeps on an open claim that Gmail took its email, for settleClaims to record.
    keep(c: SendClaim, sent: SentRecord): void;
  };
  // The email a claim sent, when the Sent folder holds it.
  findSent(c: SendClaim): Promise<SentRecord | null>;
  // What the app sent to each person, and who it gave up on, kept in the kv table.
  sent: { get(id: number): SentRecord | null; set(id: number, r: SentRecord): void };
  refused: { has(id: number): boolean; add(id: number): void; drop(id: number): void };
  // Sends that may have gone out, for the owner to confirm (outreach.unsure.<id>).
  unsure: {
    get(id: number): SendClaim | null;
    add(id: number, c: SendClaim): void;
    drop(id: number): void;
    // The day a first email the owner confirmed sent counts as a guess on, from its claim (outreach.guessOn.<id>).
    guessOn?(id: number): string | null;
    // When the owner first copied this person's email to send by hand (outreach.copied.<id>), or null.
    copiedAt?(id: number, followUp?: boolean): string | null;
  };
  // Whether the owner copied this person's email to send by hand, and the hold has not ended (outreach.hand.<id>).
  held?(id: number, at: Date): boolean;
  // When each address bounced (an ISO time), and whether the mailbox holds a bounce for one.
  bounced: { at(id: number): string | null; add(id: number, at: string): void };
  // Whether the mailbox holds a bounce for an address, since `since` when given (else the last week).
  findBounce(email: string, since?: Date): Promise<boolean>;
  // Looks in the mailbox for this person's reply now, and marks them replied when it is there.
  checkReplies(store: OutreachStore, p: Person): Promise<unknown>;
  // Runs `fn` in one database transaction: all of its writes, or none.
  atomic?<T>(fn: () => T): T;
}

export const GUESS_BOUNCE_LIMIT = 2;
export const SEND_GAP_MS = 15 * 60_000;
// How long copying an email holds it from the app's own sending.
export const HAND_HOLD_MS = 10 * 60_000;
const DAY_MS = 86_400_000;

type Database = typeof db;

// This process: a claim from any other run was left by an app that stopped mid-send.
const RUN = crypto.randomUUID();
// What Gmail took for a claim of this process whose `keep` could not be written either, by delivery token:
// settleClaims records it from here once the database can be written again.
const unkept = new Map<string, SentRecord>();
// The delivery tokens of this process's sends still waiting on Gmail. A claim of this run that is not one of
// them was left open because the database could not close it, and settleClaims settles it like a leftover.
const inFlight = new Set<string>();
// The claims of this process that sent nothing (no access token) and that the database could not close, by
// delivery token, with when the send ended: settleClaims only closes them, so the email is tried again.
const unsentOpen = new Map<string, Date>();

const copiedKey = (id: number, followUp: boolean) => (followUp ? `outreach.copiedFollowUp.${id}` : `outreach.copied.${id}`);

const kvOf = (database: Database) => {
  const kv = kvOn(database);
  return { ...kv, json: (key: string): unknown => JSON.parse(kv.get(key) ?? "null") };
};

// The open claims, kept in the kv table under their delivery tokens, which are never reused.
const claimsOn = (database: Database): SendDeps["claims"] => {
  const { get, set, drop } = kvOf(database);
  const open = () =>
    database
      .query<{ value: string }, []>("SELECT value FROM kv WHERE key GLOB 'outreach.sending.*' ORDER BY rowid")
      .all()
      .map(r => JSON.parse(r.value) as SendClaim);
  return {
    open,
    last: () => get("outreach.lastSend"),
    take: c =>
      database
        .transaction(() => {
          if (open().length) return false;
          const last = get("outreach.lastSend");
          if (last && Date.parse(c.at) - Date.parse(last) < SEND_GAP_MS) return false;
          if (!database.query("SELECT 1 FROM outreach_people WHERE id = ? AND lead_id = ? AND email = ?").get(c.person, c.lead, c.to)) return false;
          if ((get(`outreach.hand.${c.person}`) ?? "") > c.at || get(copiedKey(c.person, c.followUp))) return false;
          set(`outreach.sending.${c.delivery}`, JSON.stringify(c));
          set("outreach.lastSend", c.at);
          return true;
        })
        .immediate(),
    keep: (c, sent) => set(`outreach.sending.${c.delivery}`, JSON.stringify({ ...c, sent })),
    drop: (c, ended, before) => {
      database.transaction(() => {
        drop(`outreach.sending.${c.delivery}`);
        const last = get("outreach.lastSend");
        if (before !== undefined && last === c.at) {
          if (before === null) drop("outreach.lastSend");
          else set("outreach.lastSend", before);
          return;
        }
        if (ended && !(last && Date.parse(last) > ended.getTime())) set("outreach.lastSend", ended.toISOString());
      })();
    },
  };
};

// Whether a claim is this person's: the same id, lead and address.
const claimOf = (c: SendClaim, p: Person) => c.person === p.id && c.lead === p.lead_id && c.to === p.email;

// The sends that may have gone out, until the owner says on the page whether they did: those settled as
// unsure, and the claims still open, which another run left behind or this one is sending.
export const unsureSends = (database: Database = db, run: string = RUN) => {
  const kv = kvOf(database);
  const claims = claimsOn(database);
  const key = (id: number) => `outreach.unsure.${id}`;
  const get = (id: number) => kv.json(key(id)) as SendClaim | null;
  const openFor = (p: Person) => claims.open().find(c => claimOf(c, p)) ?? null;
  const release = (id: number) => {
    kv.drop(`outreach.hand.${id}`);
    kv.drop(copiedKey(id, false));
    kv.drop(copiedKey(id, true));
  };
  return {
    get,
    add: (id: number, c: SendClaim) => kv.set(key(id), JSON.stringify(c)),
    drop: (id: number) => kv.drop(key(id)),
    guessOn: (id: number) => kv.get(`outreach.guessOn.${id}`),
    // A first email the owner confirmed sent that was a guess when claimed holds a guess on that day.
    countGuess: (id: number, day: string) => kv.set(`outreach.guessOn.${id}`, day),
    // When the owner said an email to this person went out by hand (outreach.handSent.<id>), or null.
    sentByHand: (id: number) => kv.get(`outreach.handSent.${id}`),
    markSentByHand: (id: number, at: string) => kv.set(`outreach.handSent.${id}`, at),
    // Holds this person's email for the owner to send by hand for HAND_HOLD_MS, unless the app is sending it
    // or may have sent it, or it is no longer at the stage `from` the page copies it at (the app sent it
    // since the page looked): why not, or null. Taken in the same kind of transaction as a claim, so the two
    // never both stand. The first copy's time is kept: the email cannot have gone out by hand before it.
    hold: (p: Person, now: Date, from: Person["stage"]): string | null =>
      database
        .transaction(() => {
          if (get(p.id) || openFor(p))
            return openFor(p)?.run === run && !get(p.id)
              ? "this email is being sent right now; wait a minute"
              : "this email may have gone out already: check Gmail's Sent folder and say whether it was sent";
          const row = database
            .query<{ stage: string }, [number, number, string]>("SELECT stage FROM outreach_people WHERE id = ? AND lead_id = ? AND email = ?")
            .get(p.id, p.lead_id, p.email);
          if (row?.stage !== from) return "this email changed since the page showed it; refresh the page";
          if (from === "sent" && !p.followup_body?.trim()) return "the follow-up is not drafted yet";
          kv.set(`outreach.hand.${p.id}`, new Date(now.getTime() + HAND_HOLD_MS).toISOString());
          const copied = copiedKey(p.id, from === "sent");
          if (!kv.get(copied)) kv.set(copied, now.toISOString());
          return null;
        })
        .immediate(),
    // When the owner first copied this person's email to send by hand, or null.
    copiedAt: (id: number, followUp = false) => kv.get(copiedKey(id, followUp)),
    release,
    // Whether this person's unsure email is one the owner copied to send by hand (copiedDrafts), not a send of the app's.
    copied: (p: Person) => get(p.id)?.delivery.startsWith("hand-") ?? false,
    // A copied email the owner says did not go out: no longer refused or copied, so the app sends it again.
    notCopied: (id: number) => {
      database.transaction(() => {
        kv.drop(`outreach.refused.${id}`);
        release(id);
      })();
    },
    // When an email to this person was claimed whose outcome is not known, or null.
    pending: (p: Person) => get(p.id)?.at ?? openFor(p)?.at ?? null,
    // Whether this run is sending an email to this person right now.
    sending: (p: Person) => !get(p.id) && openFor(p)?.run === run,
    // Takes the owner's word for an unsure send, or for a claim another run left open, which the app
    // then never sends on its own. The send's claim, or why there is none to answer for. Gmail may have
    // taken a leftover claim any time up to `now`, so the next send waits SEND_GAP_MS from then.
    answer(p: Person, now = new Date()): SendClaim | string {
      const unsure = get(p.id);
      if (unsure) {
        // Its claim is still open when the database could not close it: closed with it, so settleClaims
        // neither records nor marks again an email the owner answered for.
        database.transaction(() => {
          kv.drop(key(p.id));
          const left = claims.open().find(c => c.delivery === unsure.delivery);
          if (left) claims.drop(left, now);
        })();
        return unsure;
      }
      const open = openFor(p);
      if (!open) return "no unsure email to confirm";
      if (open.run === run) return "this email is being sent right now; wait a minute";
      claims.drop(open, now);
      kv.set(`outreach.refused.${p.id}`, new Date().toISOString());
      return open;
    },
  };
};

// The deps kept in a database's kv table, and the connected mailbox.
export const storedDeps = (database: Database = db, run: string = RUN): SendDeps => {
  const { get, set, drop, json } = kvOf(database);
  return {
    send: gmail.sendOutreach,
    run,
    claims: claimsOn(database),
    findSent: c => gmail.findSentOutreach(c.delivery, c.to, new Date(c.at)),
    sent: { get: id => json(`outreach.sent.${id}`) as SentRecord | null, set: (id, r) => set(`outreach.sent.${id}`, JSON.stringify(r)) },
    refused: {
      has: id => get(`outreach.refused.${id}`) !== null,
      add: id => set(`outreach.refused.${id}`, new Date().toISOString()),
      drop: id => drop(`outreach.refused.${id}`),
    },
    unsure: unsureSends(database, run),
    held: (id, at) => (get(`outreach.hand.${id}`) ?? "") > at.toISOString(),
    bounced: { at: id => get(`outreach.bounced.${id}`), add: (id, at) => set(`outreach.bounced.${id}`, at) },
    atomic: fn => database.transaction(fn)(),
    checkReplies: (store, p) => syncOutreachMail(store, mailbox(database), p),
    findBounce: (email, since) => findBounceWith(gmail.search, email, since),
  };
};

// A valid time, or undefined.
const validTime = (t?: Date) => (t && !Number.isNaN(t.getTime()) ? t : undefined);

// The search for bounces of an email to `email` sent at `since`: a bounce from before it (an earlier
// email to the address) is not this one's. A minute early, for Gmail's clock. Without a time, the last week.
export const bounceQuery = (email: string, since?: Date) => {
  const t = validTime(since);
  return `from:(mailer-daemon OR postmaster) ${t ? `after:${Math.floor(t.getTime() / 1000) - 60}` : "newer_than:7d"} "${email}"`;
};

// A notice that an email is late and still being tried (Gmail's and Exchange's "Delay", Postfix's and
// Sendmail's warnings): it may yet arrive, so it is no bounce. Read from how the subject starts, since a
// bounce's subject may quote the email's own.
const isDelayNotice = (m: { subject?: string; snippet?: string | undefined }) =>
  /^\s*(delivery status notification \(delay\)|delivery (has been |is )?delayed|delayed mail|warning: (could not send|message still undelivered))/i.test(
    m.subject ?? "",
  ) || /\bwill (retry|keep trying) for\b/i.test(m.snippet ?? "");

// Whether the mailbox holds a bounce of the email to `email` sent at `since`: the search's minute of slack
// may hold an earlier email's bounce, so only one received at or after `since` counts.
export async function findBounceWith(
  search: (query: string, max: number) => Promise<{ receivedMs?: number; subject?: string; snippet?: string | undefined }[]>,
  email: string,
  since?: Date,
): Promise<boolean> {
  const t = validTime(since);
  return (await search(bounceQuery(email, t), 5)).some(m => !isDelayNotice(m) && (!t || m.receivedMs === undefined || m.receivedMs >= t.getTime()));
}

// Guessed addresses that bounced in the 30 days before now.
const guessBounces = (people: readonly Person[], now: Date, deps: Pick<SendDeps, "bounced">): number => {
  const since = new Date(now.getTime() - 30 * DAY_MS).toISOString();
  return people.filter(p => p.email_source === "guess" && (deps.bounced.at(p.id) ?? "") >= since).length;
};

// How many more guessed addresses today may be sent to: none once GUESS_BOUNCE_LIMIT of them bounced.
// A first email the owner confirmed sent counts as the guess it was when claimed, checked since or not.
export function guessesLeft(people: readonly Person[], now: Date, deps: Pick<SendDeps, "bounced"> & { unsure?: Pick<SendDeps["unsure"], "guessOn"> }): number {
  if (guessBounces(people, now, deps) >= GUESS_BOUNCE_LIMIT) return 0;
  const day = dayIn(outreachTimeZone(), now);
  const today = people.filter(p => p.sent_on === day && (deps.unsure?.guessOn?.(p.id) === day || (p.email_source === "guess" && p.promoted !== 1))).length;
  return Math.max(0, outreachSettings().guessedPerDay - today);
}

// Searches the mailbox for bounces of the emails the app sent in the last week, and closes each address
// that bounced. What it found, for the log, and whether every search went through: a failed search is
// left for the next call, and until one finishes no guessed address is written to.
export async function checkBounces(store: OutreachStore, now: Date, deps: SendDeps): Promise<{ found: string[]; complete: boolean }> {
  const since = dayIn(outreachTimeZone(), new Date(now.getTime() - 7 * DAY_MS));
  const recent = store
    .people()
    .filter(p => (p.stage === "sent" || p.stage === "followed_up") && (p.sent_on ?? "") >= since && deps.sent.get(p.id) && !deps.bounced.at(p.id));
  const found: string[] = [];
  for (const person of recent) {
    try {
      const record = deps.sent.get(person.id);
      const at = record?.startedAt ?? record?.at;
      if (!(await deps.findBounce(person.email, at ? new Date(at) : undefined))) continue;
    } catch {
      return { found, complete: false };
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
  return { found, complete: true };
}

// Weekdays, 8:00 to 17:59, in the owner's time zone.
export function sendingHours(now: Date, timeZone: string): boolean {
  const parts = new Intl.DateTimeFormat("en-US", { timeZone, weekday: "short", hour: "numeric", hourCycle: "h23" }).formatToParts(now);
  const weekday = parts.find(p => p.type === "weekday")?.value ?? "";
  const hour = Number(parts.find(p => p.type === "hour")?.value ?? -1);
  return !["Sat", "Sun"].includes(weekday) && hour >= 8 && hour < 18;
}

// The next email to send: a follow-up that fell due, else the day's first draft it may send. With
// `guesses` false (the bounce check did not finish) no guessed address the owner has not checked; with
// `followUps` false (the search for a reply failed) no follow-up.
export function nextToSend(
  store: OutreachStore,
  now: Date,
  deps: Pick<SendDeps, "sent" | "refused" | "bounced" | "claims" | "held" | "unsure">,
  { guesses: guessing = true, followUps = true } = {},
): { person: Person; followUp: boolean } | null {
  const s = outreachSettings();
  const tz = outreachTimeZone();
  const people = store.people();
  // A draft the owner copied may have gone out by hand, held or not: sendNext asks the owner (copiedDrafts).
  const claimed = new Set([
    ...deps.claims.open().map(c => c.person),
    ...people
      .filter(p => deps.held?.(p.id, now) === true || ((p.stage === "drafted" || p.stage === "sent") && deps.unsure.copiedAt?.(p.id, p.stage === "sent")))
      .map(p => p.id),
  ]);
  const unchecked = (p: Person) => !guessing && p.email_source === "guess" && p.promoted !== 1;
  const followUp = followUpsDue(people, dayIn(tz, now), s.followUpDays).find(
    p => !!p.followup_body?.trim() && deps.sent.get(p.id) && !deps.refused.has(p.id) && !claimed.has(p.id) && !unchecked(p),
  );
  if (followUp && followUps) return { person: followUp, followUp: true };
  // A first email that may have gone out (unsure) takes its place, and its guess's, on the day it was
  // claimed until the owner answers for it: confirmed sent, it counts by its sent day; not sent, it frees it.
  const today = dayIn(tz, now);
  const maybe = people.filter(p => {
    const u = !p.sent_on && deps.unsure.get(p.id);
    return !!u && !u.followUp && dayIn(tz, new Date(u.at)) === today;
  });
  const maybeGuesses = maybe.filter(p => deps.unsure.get(p.id)?.guess ?? (p.email_source === "guess" && p.promoted !== 1)).length;
  const guesses = guessing ? Math.max(0, guessesLeft(people, now, deps) - maybeGuesses) : 0;
  // Drafts it may not send (refused, claimed or held, or an unchecked guess while no guess may go out) are
  // left out before the day's places are counted out, so they hold none; an email that did go out today,
  // by hand or not, still takes its place.
  // A company whose first email may have gone out (unsure) waits as one written to, until the owner answers.
  const leadOf = new Map(store.leads().map(l => [l.id, l.company_key]));
  const unsureKeys = new Set(people.filter(p => !p.sent_on && deps.unsure.get(p.id)?.followUp === false).map(p => leadOf.get(p.lead_id)));
  const mayGo = (p: Person) =>
    !deps.refused.has(p.id) && !claimed.has(p.id) && !unsureKeys.has(leadOf.get(p.lead_id)) && (p.email_source !== "guess" || p.promoted === 1 || guesses > 0);
  const free = people.filter(p => p.stage !== "drafted" || mayGo(p));
  const sentAway = people.filter(p => p.stage === "drafted" && !mayGo(p) && p.sent_on === today).length;
  const first = todayList(free, store.leads(), s.perDay - maybe.length - sentAway, now, tz, s.resuggestDays, guesses > 0)[0];
  return first ? { person: first, followUp: false } : null;
}

// Settles the sends another run claimed and never recorded, whether or not autoSend is on: one found in
// the Sent folder by its delivery token counts as sent, and one not found, or when the search fails, is
// marked unsure for the owner to confirm. Never sends it again. A claim whose person is gone is only
// logged. One already marked unsure, whose claim only could not be closed, is recorded and no longer unsure
// or refused when found, and otherwise only closed. One settling at a time: a call while one runs gets its result.
let settling: Promise<string[]> | null = null;
export function settleClaims(store: OutreachStore = leadsStore, deps: SendDeps = storedDeps(), clock = () => new Date()): Promise<string[]> {
  settling ??= settle(store, deps, clock).finally(() => (settling = null));
  return settling;
}
async function settle(store: OutreachStore, deps: SendDeps, clock: () => Date): Promise<string[]> {
  const done: string[] = [];
  const claims = deps.claims.open();
  for (const delivery of unsentOpen.keys()) if (!claims.some(c => c.delivery === delivery)) unsentOpen.delete(delivery);
  for (const claim of claims) {
    // This run's sends still waiting on Gmail are left alone.
    if (claim.run === deps.run && inFlight.has(claim.delivery)) continue;
    // This run's sends that never went out are only closed, as when they ended, and tried again.
    const ended = claim.run === deps.run ? unsentOpen.get(claim.delivery) : undefined;
    if (ended) {
      deps.claims.drop(claim, ended);
      unsentOpen.delete(claim.delivery);
      logEvent("system", `Outreach: closed the send to ${claim.to}, which never went out; trying again later`);
      continue;
    }
    // Gmail took it but the database could not record it.
    const took = claim.sent ?? (claim.run === deps.run ? unkept.get(claim.delivery) : undefined);
    const found = store.person(claim.person);
    const person = found && claimOf(claim, found) ? found : null;
    // Marked unsure already, when only closing its claim failed.
    const marked = !!person && deps.unsure.get(person.id)?.delivery === claim.delivery;
    const what = claim.followUp ? "follow-up" : "first email";
    const who = person ? `${person.name} at ${store.lead(person.lead_id)?.company ?? "?"} (${claim.to})` : claim.to;
    let sent: SentRecord | null = took ?? null;
    let why = "not in the Sent folder";
    if (!sent)
      try {
        sent = await deps.findSent(claim);
      } catch (error) {
        why = `could not search the Sent folder: ${error instanceof Error ? error.message : String(error)}`;
      }
    // The owner answered for it on the page meanwhile.
    if (!deps.claims.open().some(c => c.delivery === claim.delivery)) continue;
    let line: string;
    if (!person) {
      line = `Outreach: the app stopped while sending the ${what} to ${who}, whose draft is gone since; it is ${sent ? "in the Sent folder" : why}`;
    } else if (sent) {
      const at = sent.at ?? claim.at;
      // Recorded and, found, no longer unsure or refused, all at once: should a write fail, none stands, so
      // no follow-up goes out while the owner is still asked, and a later call does it all again.
      const record = () => {
        if (!claim.followUp) deps.sent.set(person.id, { startedAt: claim.at, ...sent, at });
        store.setStage(person.id, claim.followUp ? "followed_up" : "sent", dayIn(outreachTimeZone(), new Date(at)));
        if (marked) {
          deps.refused.drop(person.id);
          deps.unsure.drop(person.id);
        }
      };
      try {
        if (deps.atomic) deps.atomic(record);
        else record();
      } catch (error) {
        // Left open, to record on a later call.
        const failed = `Outreach: could not record the ${what} to ${who}, which Gmail took (${error instanceof Error ? error.message : String(error)}); trying again later`;
        logEvent("error", failed);
        done.push(failed);
        continue;
      }
      line = took
        ? `Outreach: recorded the ${what} to ${who}, which Gmail took earlier; marked sent`
        : `Outreach: the ${what} to ${who} went out before the app stopped; marked sent`;
    } else if (marked) {
      line = `Outreach: closed the send of the ${what} to ${who}, which is ${why}; it still waits for you to confirm on the page`;
    } else {
      deps.refused.add(person.id);
      deps.unsure.add(person.id, claim);
      line = `Outreach: the app stopped while sending the ${what} to ${who}, and it is ${why}; it may have gone out, so it is not sent again: check Gmail's Sent folder and confirm on the page`;
    }
    logEvent(person && (sent || marked) ? "system" : "error", line);
    done.push(line);
    // Gmail may have taken it any time up to now: the next send waits SEND_GAP_MS from here.
    deps.claims.drop(claim, clock());
    unkept.delete(claim.delivery);
  }
  return done;
}

// Drafts the owner copied to send by hand whose hold ended without an answer: they may have gone out by
// hand, so they are marked unsure from the copy's time, for the owner to confirm, and never sent by the app.
function copiedDrafts(store: OutreachStore, now: Date, deps: SendDeps): string[] {
  const done: string[] = [];
  for (const p of store.people()) {
    const followUp = p.stage === "sent";
    const copied = followUp || p.stage === "drafted" ? deps.unsure.copiedAt?.(p.id, followUp) : null;
    if (!copied || deps.held?.(p.id, now) || (!followUp && deps.refused.has(p.id)) || deps.unsure.get(p.id) || deps.claims.open().some(c => claimOf(c, p)))
      continue;
    const claim: SendClaim = {
      run: deps.run,
      at: copied,
      person: p.id,
      lead: p.lead_id,
      to: p.email,
      subject: followUp ? `Re: ${p.subject}` : p.subject,
      followUp,
      delivery: `hand-${crypto.randomUUID()}`,
      guess: !followUp && p.email_source === "guess" && p.promoted !== 1,
    };
    const mark = () => {
      deps.refused.add(p.id);
      deps.unsure.add(p.id, claim);
    };
    if (deps.atomic) deps.atomic(mark);
    else mark();
    const line = `Outreach: you copied the ${followUp ? "follow-up" : "first email"} to ${p.name} at ${store.lead(p.lead_id)?.company ?? "?"} (${p.email}) to send by hand and did not mark it sent; the app does not send it: check Gmail's Sent folder and confirm on the page`;
    logEvent("system", line);
    done.push(line);
  }
  return done;
}

// Sends at most one email, SEND_GAP_MS after the last. What happened, for the log, or null when there was
// nothing to send.
export async function sendNext(store: OutreachStore = leadsStore, now = new Date(), deps: SendDeps = storedDeps()): Promise<string | null> {
  // The time as the call goes on, counted from `now`.
  const started = performance.now();
  const clock = () => new Date(now.getTime() + Math.round(performance.now() - started));
  const settled = await settleClaims(store, deps, clock);
  if (settled.length) return settled.join("\n");
  if (!outreachSettings().autoSend || !sendingHours(now, outreachTimeZone())) return null;
  const asked = copiedDrafts(store, now, deps);
  if (asked.length) return asked.join("\n");
  const last = deps.claims.last();
  if (deps.claims.open().length || (last && now.getTime() - Date.parse(last) < SEND_GAP_MS)) return null;
  // Bounces are looked for only when there is something to send.
  if (!nextToSend(store, now, deps)) return null;
  const { complete } = await checkBounces(store, now, deps);
  let next = nextToSend(store, now, deps, { guesses: complete });
  // They may have answered since the last mail check: nobody who did gets a follow-up. Someone found to have
  // is marked replied, and the next one due is checked in turn.
  for (const checked = new Set<number>(); next?.followUp && !checked.has(next.person.id);) {
    checked.add(next.person.id);
    let followUps = true;
    try {
      await deps.checkReplies(store, next.person);
    } catch (error) {
      followUps = false;
      logEvent(
        "error",
        `Outreach: could not look for a reply before a follow-up, so none goes out now: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    next = nextToSend(store, now, deps, { guesses: complete, followUps });
  }
  if (!next || !outreachSettings().autoSend) return null;
  const { person, followUp } = next;
  const lead = store.lead(person.lead_id);
  const who = `${person.name} at ${lead?.company ?? "?"}`;
  const day = dayIn(outreachTimeZone(), now);
  const thread = followUp ? deps.sent.get(person.id) : null;
  const subject = followUp ? `Re: ${person.subject}` : person.subject;
  const claim: SendClaim = {
    run: deps.run,
    at: clock().toISOString(),
    person: person.id,
    lead: person.lead_id,
    to: person.email,
    subject,
    followUp,
    delivery: `outreach-${crypto.randomUUID()}`,
    ...(followUp ? {} : { guess: person.email_source === "guess" && person.promoted !== 1 }),
  };
  inFlight.add(claim.delivery);
  if (!deps.claims.take(claim)) {
    inFlight.delete(claim.delivery);
    return null;
  }
  // Set when Gmail refused the email: nothing went out, so the next send need not wait for this one.
  let unsent = false;
  // Set when nothing went out for the mailbox's sake (GmailSendError.retry): it is tried again.
  let retry = false;
  // Set when Gmail took the email and the database could not record it: the claim stays open.
  let kept = false;
  // Set once the outcome is in the database; until then the claim stays open, for settleClaims to settle.
  let recorded = false;
  // What Gmail took, when it did.
  let record: SentRecord | undefined;
  try {
    const sent = await deps.send({
      to: person.email,
      subject,
      text: followUp ? (person.followup_body ?? "") : person.body,
      ...(thread ? { thread } : {}),
      delivery: claim.delivery,
    });
    record = { threadId: sent.threadId, messageId: sent.messageId, at: clock().toISOString(), startedAt: claim.at };
    // Whether the stage moved to sent or followed_up: not when the owner changed it while Gmail had the email.
    let moved: boolean;
    try {
      if (!followUp) deps.sent.set(person.id, record);
      // It went out whatever the stage: its day counts for the day's places and the company's wait.
      store.setDay(person.id, followUp ? "followed_up" : "sent", day);
      // Only from the stage it was sent at: a stage the owner set meanwhile (replied, closed) stands.
      moved = store.setStage(person.id, followUp ? "followed_up" : "sent", day, [person.stage]);
      recorded = true;
    } catch (error) {
      // It went out: the send gap still counts from it, and a later call records it (settleClaims).
      kept = true;
      try {
        deps.claims.keep(claim, record);
      } catch {
        // Kept in memory instead, so the claim is not left open for good.
        unkept.set(claim.delivery, record);
      }
      const what = `Outreach: sent the ${followUp ? "follow-up" : "first email"} to ${who} (${person.email}) but could not record it (${error instanceof Error ? error.message : String(error)}); trying again later`;
      logEvent("error", what);
      return what;
    }
    const what = `Outreach: sent the ${followUp ? "follow-up" : "first email"} to ${who} (${person.email})${moved ? "" : "; kept the stage you set meanwhile"}`;
    logEvent("system", what);
    return what;
  } catch (error) {
    if (error instanceof gmail.GmailSendError && error.ambiguous) {
      // Gmail may or may not have taken it: not counted as sent, never sent again, and left for the owner to
      // check in the Sent folder. Should these writes fail, the claim stays open and settleClaims does it.
      deps.refused.add(person.id);
      deps.unsure.add(person.id, claim);
      recorded = true;
      const what = `Outreach: the ${followUp ? "follow-up" : "first email"} to ${who} may not have gone out (${error.message}); it is not sent again: check Gmail's Sent folder and confirm on the page`;
      logEvent("error", what);
      return what;
    }
    if (error instanceof gmail.GmailSendError && error.retry) {
      // No access token, no answer on whose mailbox it is, or a rate limit: not refused, and tried again on a later
      // call. The claim closes as a send that ended now, so a Google that keeps failing is tried no more
      // often than one email every SEND_GAP_MS, and nothing went out to count against the day's places.
      retry = true;
      recorded = true;
      const what = `Outreach: could not send to ${who} (${error.message}); nothing went out, trying again later`;
      logEvent("error", what);
      return what;
    }
    deps.refused.add(person.id);
    unsent = true;
    recorded = true;
    const what = `Outreach: could not send to ${who} (${error instanceof Error ? error.message : String(error)}); left for you on the page`;
    logEvent("error", what);
    return what;
  } finally {
    inFlight.delete(claim.delivery);
    if (kept || !recorded) {
      // Open until recorded (settleClaims).
    } else {
      const ended = clock();
      try {
        if (unsent) deps.claims.drop(claim, undefined, last);
        else deps.claims.drop(claim, ended);
      } catch (error) {
        // Left open and settled by a later call; what Gmail took is recorded from memory, not searched for,
        // and one that never went out is only closed.
        if (record) unkept.set(claim.delivery, record);
        if (retry) unsentOpen.set(claim.delivery, ended);
        // eslint-disable-next-line no-unsafe-finally
        throw error;
      }
    }
  }
}
