// Early outreach's automatic sending (outreach.autoSend), from the connected Gmail mailbox. One email a
// call, so the scheduler spreads them out, and only on weekdays from 8 AM to 6 PM in the owner's time zone.
// A first email goes only to an address that was found (a public page or Hunter.io), never to a guessed
// one unless the owner marked it checked on the page. A follow-up goes only to someone whose first email the app
// sent itself, as a reply in that thread. A send whose outcome is unknown counts as sent, so nobody gets
// the same email twice; a refused one is not tried again.
import { kvGet, kvSet, logEvent } from "./db";
import * as gmail from "./gmail";
import type { OutreachStore, Person } from "./leads";
import { followUpsDue, todayList } from "./outreach-plan";
import { leadsStore, outreachSettings, outreachTimeZone } from "./outreach-scout";
import { dayIn } from "./referral-plan";

export interface SentRecord {
  threadId: string;
  messageId: string;
}
export interface SendDeps {
  send: typeof gmail.sendOutreach;
  // What the app sent to each person, and who it gave up on, kept in the kv table.
  sent: { get(id: number): SentRecord | null; set(id: number, r: SentRecord): void };
  refused: { has(id: number): boolean; add(id: number): void };
}

const kvDeps = (): SendDeps => ({
  send: gmail.sendOutreach,
  sent: {
    get: id => JSON.parse(kvGet(`outreach.sent.${id}`) ?? "null") as SentRecord | null,
    set: (id, r) => kvSet(`outreach.sent.${id}`, JSON.stringify(r)),
  },
  refused: { has: id => kvGet(`outreach.refused.${id}`) !== null, add: id => kvSet(`outreach.refused.${id}`, new Date().toISOString()) },
});

// Weekdays, 8:00 to 17:59, in the owner's time zone.
export function sendingHours(now: Date, timeZone: string): boolean {
  const parts = new Intl.DateTimeFormat("en-US", { timeZone, weekday: "short", hour: "numeric", hourCycle: "h23" }).formatToParts(now);
  const weekday = parts.find(p => p.type === "weekday")?.value ?? "";
  const hour = Number(parts.find(p => p.type === "hour")?.value ?? -1);
  return !["Sat", "Sun"].includes(weekday) && hour >= 8 && hour < 18;
}

// The next email to send: a follow-up that fell due, else the day's first found-address draft.
export function nextToSend(store: OutreachStore, now: Date, deps: Pick<SendDeps, "sent" | "refused">): { person: Person; followUp: boolean } | null {
  const s = outreachSettings();
  const tz = outreachTimeZone();
  const people = store.people();
  const followUp = followUpsDue(people, dayIn(tz, now), s.followUpDays).find(p => !!p.followup_body?.trim() && deps.sent.get(p.id) && !deps.refused.has(p.id));
  if (followUp) return { person: followUp, followUp: true };
  const first = todayList(people, store.leads(), s.perDay, now, tz, s.resuggestDays).find(
    p => (p.email_source !== "guess" || p.promoted === 1) && !deps.refused.has(p.id),
  );
  return first ? { person: first, followUp: false } : null;
}

// Sends at most one email. What happened, for the log, or null when there was nothing to send.
export async function sendNext(store: OutreachStore = leadsStore, now = new Date(), deps: SendDeps = kvDeps()): Promise<string | null> {
  if (!outreachSettings().autoSend || !sendingHours(now, outreachTimeZone())) return null;
  const next = nextToSend(store, now, deps);
  if (!next) return null;
  const { person, followUp } = next;
  const lead = store.lead(person.lead_id);
  const who = `${person.name} at ${lead?.company ?? "?"}`;
  const day = dayIn(outreachTimeZone(), now);
  const thread = followUp ? deps.sent.get(person.id) : null;
  try {
    const sent = await deps.send({
      to: person.email,
      subject: followUp ? `Re: ${person.subject}` : person.subject,
      text: followUp ? (person.followup_body ?? "") : person.body,
      ...(thread ? { thread } : {}),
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
  }
}
