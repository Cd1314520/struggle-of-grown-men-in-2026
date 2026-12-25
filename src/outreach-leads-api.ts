// The Early outreach page as the app serves it: its state, the owner's changes, and the read-only mail
// check that notices replies. Nothing here sends anything (docs/outreach.md). (src/outreach.ts is the
// Referrals page's module.)
import type { OutreachItem, OutreachState } from "./api-types";
import { db, kvOn } from "./db";
import * as gmail from "./gmail";
import { isPersonStage, PERSON_STAGES, type Lead, type OutreachStore, type Person } from "./leads";
import { followUpsDue, isFresh, todayList } from "./outreach-plan";
import { leadsStore, outreachSettings, outreachTimeZone } from "./outreach-scout";
import { storedDeps, unsureSends, type SentRecord } from "./outreach-send";
import { dayIn } from "./referral-plan";

const OPEN = new Set<Person["stage"]>(["sent", "followed_up"]);

export function outreachState(store: OutreachStore = leadsStore, now = new Date(), unsure = unsureSends()): OutreachState {
  const s = outreachSettings();
  const tz = outreachTimeZone();
  const day = dayIn(tz, now);
  const leads = store.leads();
  const people = store.people();
  const byId = new Map(leads.map(l => [l.id, l]));
  const item = (person: Person): OutreachItem[] => {
    const lead = byId.get(person.lead_id);
    const maybe = unsure.pending(person);
    return lead
      ? [
          {
            person,
            lead,
            ...(maybe ? { unsure: maybe } : {}),
            ...(maybe && unsure.sending(person) ? { sending: true as const } : {}),
            ...(maybe && unsure.copied(person) ? { copied: true as const } : {}),
          },
        ]
      : [];
  };
  const today = todayList(people, leads, s.perDay, now, tz, s.resuggestDays);
  const todayIds = new Set(today.map(p => p.id));
  const due = followUpsDue(people, day, s.followUpDays);
  const dueIds = new Set(due.map(p => p.id));
  const live = (p: Person) => {
    const lead = byId.get(p.lead_id);
    return !!lead && lead.status !== "dropped" && isFresh(lead, now);
  };
  // A draft whose email may have gone out stays on the page, stale or not, until the owner answers for it;
  // so does one he copied to send by hand, until he marks it, unless he dropped the company.
  const copied = (p: Person) => !!unsure.copiedAt(p.id) && byId.get(p.lead_id)?.status !== "dropped";
  const drafted = people.filter(p => p.stage === "drafted" && !todayIds.has(p.id) && (live(p) || unsure.pending(p) || copied(p)));
  return {
    day,
    sentToday: people.filter(p => p.sent_on === day).length,
    perDay: s.perDay,
    sendFrom: s.sendFrom,
    gmail: gmail.gmailStatus().connected,
    today: today.flatMap(item),
    followUps: due.flatMap(item),
    checkFirst: drafted.filter(p => p.email_confidence === "low" && !p.promoted).flatMap(item),
    waiting: [...drafted.filter(p => p.email_confidence !== "low" || p.promoted), ...people.filter(p => OPEN.has(p.stage) && !dueIds.has(p.id))].flatMap(item),
    replied: people.filter(p => p.stage === "replied").flatMap(item),
    done: people.filter(p => p.stage === "no_response" || p.stage === "closed").flatMap(item),
  };
}

// The owner's change to one person: a new stage, a low-confidence address checked by hand, or whether an
// email the app may have sent before it stopped (unsure) did go out. The error, or null.
export function changePerson(
  id: number,
  b: Record<string, unknown>,
  store: OutreachStore = leadsStore,
  now = new Date(),
  unsure = unsureSends(),
): string | null {
  const person = store.person(id);
  if (!person) return "no such person";
  // An email that may be on its way, or may have gone out, is not marked sent by hand: the owner answers
  // for it (unsure) once the app is done with it.
  if (b["unsure"] === undefined && (b["stage"] === "sent" || b["stage"] === "followed_up") && unsure.pending(person)) {
    return unsure.sending(person)
      ? "this email is being sent right now; wait a minute"
      : "this email may have gone out already: check Gmail's Sent folder and say whether it was sent";
  }
  if (b["unsure"] !== undefined) {
    if (b["unsure"] !== "sent" && b["unsure"] !== "not_sent") return "unsure must be sent or not_sent";
    const claim = unsure.answer(person, now);
    if (typeof claim === "string") return claim;
    if (b["unsure"] === "not_sent" && claim.delivery.startsWith("hand-")) unsure.notCopied(id);
    if (b["unsure"] === "sent") {
      if (claim.delivery.startsWith("hand-")) unsure.release(id);
      store.setStage(id, claim.followUp ? "followed_up" : "sent", dayIn(outreachTimeZone(), new Date(claim.at)));
      if (!claim.followUp) unsure.markSentByHand(id, claim.at);
      // Still a guess on its day if it was one when claimed, though the address was checked since.
      if (claim.guess) unsure.countGuess(id, dayIn(outreachTimeZone(), new Date(claim.at)));
    }
  }
  // The owner is copying the email to send it by hand: the app keeps off it for a while.
  if (b["hold"] === true) {
    if (!isPersonStage(b["from"])) return "hold needs from: the stage the page copies the email at";
    const why = unsure.hold(person, now, b["from"]);
    if (why) return why;
  }
  if (b["promote"] === true) store.promote(id);
  if (b["stage"] !== undefined) {
    if (!isPersonStage(b["stage"])) return `stage must be one of ${PERSON_STAGES.join(", ")}`;
    // When a first email went out by hand, so mail from before it is not taken for its reply: when the
    // owner first copied it, if he did, since he may mark it sent long after sending it.
    const copied = unsure.copiedAt(id);
    unsure.drop(id);
    unsure.release(id);
    if (b["stage"] === "sent" && person.stage === "drafted") unsure.markSentByHand(id, copied && copied < now.toISOString() ? copied : now.toISOString());
    store.setStage(id, b["stage"], dayIn(outreachTimeZone(), now));
  }
  return null;
}

export function dropLead(id: number, store: OutreachStore = leadsStore): string | null {
  if (!store.lead(id)) return "no such lead";
  store.setLeadStatus(id, "dropped" satisfies Lead["status"]);
  return null;
}

// The people written to whose address has written back.
export const replyBumps = (people: readonly Person[], from: ReadonlySet<string>): number[] =>
  people.filter(p => OPEN.has(p.stage) && from.has(p.email)).map(p => p.id);

export interface MailCheck {
  connected(): boolean;
  // autoReply: an automatic answer (out of office), which is not a reply.
  search(query: string, max: number): Promise<{ id?: string; thread?: string; subject: string; receivedMs?: number; autoReply?: boolean }[]>;
  // What others wrote in a thread, from any address.
  thread?(id: string): ReturnType<MailCheck["search"]>;
  // The first email the app sent this person, when it sent it (outreach.sent.<id>).
  sent(id: number): SentRecord | null;
  // When the owner said the first email went out by hand, or null.
  sentByHand?(id: number): string | null;
  // The message each person's reply was found in (outreach.reply.<id>), so it stays theirs.
  replies?: { get(id: number): string | null; set(id: number, message: string): void };
}
// Up to `max` messages, across Gmail's pages of 25.
export const searchPages = async <M>(
  query: string,
  max: number,
  fetchPage: (query: string, max: number, page?: string) => Promise<{ messages: M[]; next?: string | null }> = gmail.searchPage as never,
): Promise<M[]> => {
  const out: M[] = [];
  let page: string | undefined;
  do {
    const r = await fetchPage(query, max - out.length, page);
    out.push(...r.messages);
    page = r.next ?? undefined;
  } while (page && out.length < max);
  return out;
};
export const mailbox = (database: typeof db = db): MailCheck => ({
  connected: () => gmail.gmailStatus().connected,
  search: (query, max) => searchPages(query, max, gmail.searchPage),
  thread: gmail.threadMail,
  sent: id => storedDeps(database).sent.get(id),
  sentByHand: id => unsureSends(database).sentByHand(id),
  replies: { get: id => kvOn(database).get(`outreach.reply.${id}`), set: (id, message) => kvOn(database).set(`outreach.reply.${id}`, message) },
});

// Whether mail from a person answers the email written to them: it came on or after the day that email
// went out (after the moment the app sent it, when it did), and is in the thread the app sent it in or
// titled as a reply to it. Mail the person sent before (a newsletter, an earlier exchange) is not a reply.
const answers =
  (p: Person, sent: SentRecord | null, tz: string, threads: ReadonlySet<string> = new Set(), sentAt: string | null = sent?.at ?? null) =>
  (m: { thread?: string; subject: string; receivedMs?: number }): boolean => {
    if (!m.receivedMs) return false;
    // After the moment it went out, when that is known, else on or after its day.
    if (sentAt ? m.receivedMs < Date.parse(sentAt) : dayIn(tz, new Date(m.receivedMs)) < (p.sent_on ?? p.followed_up_on ?? "")) return false;
    if (sent && m.thread === sent.threadId) return true;
    // In a thread the app started with someone else, it answers that email, whatever its title.
    if (m.thread && threads.has(m.thread)) return false;
    const bare = (t: string) =>
      t
        .replace(/^(\s*(re|aw|sv|fwd?)\s*:)+/i, "")
        .trim()
        .toLowerCase();
    return /^\s*(re|aw)\s*:/i.test(m.subject) && !!bare(p.subject) && bare(m.subject) === bare(p.subject);
  };

// Searches the connected mailbox, read only, for replies from each person written to (or with `only`, that
// person): mail from their address, and whatever others wrote in the thread the app sent the email in, since
// people answer from another address too. Replies to another address (the owner's school mail) are found only when he forwards them there; otherwise he marks them.
// A person the owner moved on meanwhile (closed, say) stays where the owner put them.
export async function syncOutreachMail(
  store: OutreachStore = leadsStore,
  mail: MailCheck = mailbox(),
  only?: Person,
): Promise<{ checked: number; replied: number }> {
  if (!mail.connected()) return { checked: 0, replied: 0 };
  const tz = outreachTimeZone();
  const people = store.people();
  const open = people.filter(p => OPEN.has(p.stage) && (!only || p.email === only.email));
  // Each person answered on their own: two outreach records to one address are not both replied to. A
  // message answers one record: the one whose thread it is in, else the one sent last before it.
  const wrote = new Set<number>();
  const threads = new Set(people.flatMap(p => mail.sent(p.id)?.threadId ?? []));
  const sentAt = (p: Person) => mail.sent(p.id)?.at ?? mail.sentByHand?.(p.id) ?? null;
  // When an email went out, for ordering two to one address: its time, else its day.
  const when = (p: Person) => sentAt(p) ?? p.sent_on ?? "";
  const searched = new Map<string, Awaited<ReturnType<MailCheck["search"]>>>();
  for (const p of open) {
    const box = searched.get(p.email) ?? (await mail.search(`from:${p.email} newer_than:30d`, 100));
    const thread = mail.sent(p.id)?.threadId;
    const inThread = thread && mail.thread ? await mail.thread(thread) : [];
    searched.set(p.email, [...box, ...inThread.filter(m => !box.some(b => b.id === m.id))]);
  }
  // Recorded after the stages, so a stop between the two never leaves a reply counted as read and unused.
  const used: [number, string][] = [];
  for (const [email, box] of searched) {
    const all = people.filter(p => p.email === email);
    // A message already found to be someone's reply stays theirs. One marked replied before replies were
    // kept still takes the reply it was marked for, so that is not handed to another record.
    const kept = new Set(all.flatMap(p => mail.replies?.get(p.id) ?? []));
    const free = new Set(all.filter(p => OPEN.has(p.stage) || (p.stage === "replied" && !mail.replies?.get(p.id))).map(p => p.id));
    // Oldest first, each to one record, so replies match outreach records one to one and an answer once
    // given does not move when later mail comes in.
    for (const m of [...box].filter(m => !m.autoReply && (!m.id || !kept.has(m.id))).sort((x, y) => (x.receivedMs ?? 0) - (y.receivedMs ?? 0))) {
      const inThread = all.find(p => !!m.thread && mail.sent(p.id)?.threadId === m.thread);
      const fits = (p: Person) => free.has(p.id) && answers(p, mail.sent(p.id), tz, threads, sentAt(p))(m);
      const by = inThread
        ? fits(inThread)
          ? inThread
          : undefined
        : all.filter(fits).sort((x, y) => (when(y) > when(x) ? 1 : when(y) < when(x) ? -1 : y.id - x.id))[0];
      if (!by) continue;
      free.delete(by.id);
      if (m.id) used.push([by.id, m.id]);
      if (OPEN.has(by.stage)) wrote.add(by.id);
    }
  }
  const day = dayIn(tz);
  const ids = [...wrote].filter(id => store.setStage(id, "replied", day, [...OPEN]));
  for (const [id, message] of used) mail.replies?.set(id, message);
  return { checked: open.length, replied: ids.length };
}
