// The Early outreach page as the app serves it: its state, the owner's changes, and the read-only mail
// check that notices replies. Nothing here sends anything (docs/outreach.md). (src/outreach.ts is the
// Referrals page's module.)
import type { OutreachItem, OutreachState } from "./api-types";
import * as gmail from "./gmail";
import { isPersonStage, PERSON_STAGES, type Lead, type OutreachStore, type Person } from "./leads";
import { followUpsDue, isFresh, todayList } from "./outreach-plan";
import { leadsStore, outreachSettings, outreachTimeZone } from "./outreach-scout";
import { unsureSends } from "./outreach-send";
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
    return lead ? [{ person, lead, ...(maybe ? { unsure: maybe } : {}), ...(maybe && unsure.sending(person) ? { sending: true as const } : {}) }] : [];
  };
  const today = todayList(people, leads, s.perDay, now, tz, s.resuggestDays);
  const todayIds = new Set(today.map(p => p.id));
  const due = followUpsDue(people, day, s.followUpDays);
  const dueIds = new Set(due.map(p => p.id));
  const live = (p: Person) => {
    const lead = byId.get(p.lead_id);
    return !!lead && lead.status !== "dropped" && isFresh(lead, now);
  };
  // A draft whose email may have gone out stays on the page, stale or not, until the owner answers for it.
  const drafted = people.filter(p => p.stage === "drafted" && !todayIds.has(p.id) && (live(p) || unsure.pending(p)));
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
    const claim = unsure.answer(person);
    if (typeof claim === "string") return claim;
    if (b["unsure"] === "sent") store.setStage(id, claim.followUp ? "followed_up" : "sent", dayIn(outreachTimeZone(), new Date(claim.at)));
  }
  if (b["promote"] === true) store.promote(id);
  if (b["stage"] !== undefined) {
    if (!isPersonStage(b["stage"])) return `stage must be one of ${PERSON_STAGES.join(", ")}`;
    unsure.drop(id);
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

// Searches the connected mailbox, read only, for mail from each person written to. Replies to another
// address (the owner's school mail) are found only when he forwards them there; otherwise he marks them.
export async function syncOutreachMail(store: OutreachStore = leadsStore): Promise<{ checked: number; replied: number }> {
  if (!gmail.gmailStatus().connected) return { checked: 0, replied: 0 };
  const open = store.people().filter(p => OPEN.has(p.stage));
  const wrote = new Set<string>();
  for (const p of open) if ((await gmail.search(`from:${p.email} newer_than:30d`, 1)).length) wrote.add(p.email);
  const ids = replyBumps(open, wrote);
  const day = dayIn(outreachTimeZone());
  for (const id of ids) store.setStage(id, "replied", day);
  return { checked: open.length, replied: ids.length };
}
