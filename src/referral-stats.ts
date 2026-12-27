// The Referrals page's Stats view: the people the owner has written to on LinkedIn and by cold email, how far
// each got, and which answers are known. Pure: tested without a database.
//
// `requested` says nobody has recorded an answer, not that the person said no. Whether that silence means
// anything depends on the day the LinkedIn answers were last checked (checkedOn): an invite sent on or before
// it has no answer yet, a later one has not been checked.
import type { ReferralCompanyStats, ReferralGroup, ReferralGroups, ReferralPersonRow, ReferralPersonStatus, ReferralStats } from "./api-types";
import { companyKey } from "./company-key";
import type { Lead, Person } from "./leads";
import type { Contact } from "./referrals";

const DAY_MS = 86_400_000;

// A real calendar day written YYYY-MM-DD.
export function isDay(s: unknown): s is string {
  if (typeof s !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
  const at = new Date(`${s}T00:00:00Z`);
  return !Number.isNaN(at.getTime()) && at.toISOString().slice(0, 10) === s;
}
const plusDays = (day: string, n: number) => new Date(Date.parse(`${day}T00:00:00Z`) + n * DAY_MS).toISOString().slice(0, 10);
// The Monday of a day's week.
export const weekOf = (day: string) => plusDays(day, -((new Date(`${day}T00:00:00Z`).getUTCDay() + 6) % 7));
// Every Monday from the week of the first day to the week of `today`, or of the last day when that is later.
function weeksOf(days: readonly string[], today: string): string[] {
  const sorted = [...days].sort();
  const first = sorted[0],
    latest = sorted.at(-1);
  if (first === undefined || latest === undefined) return [];
  const last = weekOf(latest > today ? latest : today);
  const out: string[] = [];
  for (let w = weekOf(first); w <= last; w = plusDays(w, 7)) out.push(w);
  return out;
}

// The LinkedIn steps in order; reaching one implies those before it.
const LADDER = [
  ["requested", "requested_on"],
  ["connected", "connected_on"],
  ["messaged", "messaged_on"],
  ["followed_up", "followed_up_on"],
  ["replied", "replied_on"],
  ["referred", "referred_on"],
] as const;
const INVITED = 0,
  ACCEPTED = 1,
  MESSAGED = 2,
  REPLIED = 4,
  REFERRED = 5;
// How far a contact got: their stage, or a later step with a day. -1: nothing was sent.
function reached(c: Contact): number {
  let step = c.stage === "declined" || c.stage === "no_response" ? INVITED : -1; // an answer, or none, to something sent
  LADDER.forEach(([stage, day], i) => {
    if (c.stage === stage || c[day]) step = i;
  });
  return step;
}

const day = (s: string | null) => (isDay(s) ? s : null);
const noGroups = (): ReferralGroups => ({ accepted: 0, declined: 0, noAnswer: 0, notChecked: 0 });
const GROUP_STATUS = { accepted: "accepted", declined: "declined", noAnswer: "no_answer", notChecked: "not_checked" } as const;

export function referralStats(input: {
  contacts: readonly Contact[];
  people: readonly { person: Person; lead: Pick<Lead, "company" | "company_key"> }[];
  // By contact: the day the owner's network says they connected. A stage set by hand has only the day it was set.
  network?: ReadonlyMap<number, string>;
  checkedOn: string | null;
  today: string;
}): ReferralStats {
  const { checkedOn, today, network } = input;
  const groups = noGroups();
  const steps = { invites: 0, accepted: 0, messaged: 0, replied: 0, referred: 0 };
  const known = { messaged: 0, replied: 0, referred: 0 };
  const email = { sent: 0, followedUp: 0, replied: 0 };
  let covered = 0,
    acceptedCovered = 0;
  const invites: { on: string | null; group: ReferralGroup }[] = [];
  const emails: { on: string | null; replied: boolean }[] = [];
  const rows: ReferralPersonRow[] = [];

  const companies = new Map<string, ReferralCompanyStats>();
  // The employer of one more person contacted.
  const companyOf = (key: string, name: string): ReferralCompanyStats => {
    const id = key || companyKey(name) || name;
    let c = companies.get(id);
    if (!c) {
      c = { key: id, company: name, people: 0, invites: 0, ...noGroups(), messagedKnown: 0, emails: 0, emailReplies: 0 };
      companies.set(id, c);
    }
    c.people++;
    return c;
  };
  const addEmail = (row: Omit<ReferralPersonRow, "channel" | "companyKey">, key: string, followedUp: boolean, replied: boolean) => {
    const co = companyOf(key, row.company);
    email.sent++;
    co.emails++;
    if (followedUp) email.followedUp++;
    if (replied) {
      email.replied++;
      co.emailReplies++;
    }
    emails.push({ on: row.sentOn, replied });
    rows.push({ ...row, channel: "email", companyKey: co.key });
  };

  for (const c of input.contacts) {
    if (c.stage === "drafted") continue;
    const step = reached(c);
    if (step < INVITED) continue; // closed before anything was sent
    const base = { key: `contact:${c.id}`, contactId: c.id, name: c.name, title: c.title, company: c.company, url: c.profile_url };
    const replied = step >= REPLIED;
    // The day of the answer the status names: the last one they gave.
    const answeredOn = (c.stage === "declined" ? day(c.closed_on) : null) ?? day(c.referred_on) ?? day(c.replied_on);
    const finished: ReferralPersonStatus | null =
      step === REFERRED
        ? "referred"
        : c.stage === "declined"
          ? "declined"
          : replied
            ? "replied"
            : c.stage === "no_response" || c.stage === "closed"
              ? c.stage
              : null;

    // A connection the owner had already, whatever else they are to the owner: no invite is recorded and they
    // connected before they were added. There was no invite, so they are contacted once messaged.
    const before = (on: string | null | undefined) => isDay(on) && on < c.added_on;
    const alreadyKnown = !c.requested_on && (c.relation === "connection" || before(c.connected_on) || before(network?.get(c.id)));
    if (alreadyKnown && step < MESSAGED && c.stage !== "declined" && c.stage !== "no_response") continue;
    // A contact with an address and neither an invite nor a connection was written to by email.
    if (c.relation !== "connection" && c.email && !c.requested_on && !c.connected_on && step >= MESSAGED) {
      const followedUp = c.stage === "followed_up" || !!c.followed_up_on;
      addEmail(
        {
          ...base,
          sentOn: day(c.messaged_on) ?? day(c.followed_up_on),
          status: finished ?? (followedUp ? "followed_up" : "no_answer"),
          answeredOn,
        },
        c.company_key,
        followedUp,
        replied,
      );
      continue;
    }

    const co = companyOf(c.company_key, c.company);
    const row = { ...base, channel: "linkedin" as const, companyKey: co.key };
    if (alreadyKnown) {
      co.messagedKnown++;
      known.messaged++;
      if (replied) known.replied++;
      if (step >= REFERRED) known.referred++;
      rows.push({
        ...row,
        sentOn: day(c.messaged_on) ?? day(c.followed_up_on),
        status: finished ?? "messaged",
        answeredOn,
      });
      continue;
    }

    const sentOn = day(c.requested_on);
    // An invite with no day of its own went out no later than the first thing recorded after it.
    const sentBy = sentOn ?? [c.connected_on, c.messaged_on, c.followed_up_on, c.replied_on, c.referred_on, c.closed_on].filter(isDay).sort()[0];
    const checked = checkedOn !== null && sentBy !== undefined && sentBy <= checkedOn;
    const group: ReferralGroup =
      step >= ACCEPTED ? "accepted" : c.stage === "declined" ? "declined" : c.stage === "no_response" || checked ? "noAnswer" : "notChecked";
    steps.invites++;
    if (step >= ACCEPTED) steps.accepted++;
    if (step >= MESSAGED) steps.messaged++;
    if (replied) steps.replied++;
    if (step >= REFERRED) steps.referred++;
    if (checked) {
      covered++;
      if (group === "accepted") acceptedCovered++;
    }
    groups[group]++;
    co.invites++;
    co[group]++;
    invites.push({ on: sentOn, group });
    rows.push({
      ...row,
      sentOn,
      status: finished ?? (step >= MESSAGED ? "messaged" : GROUP_STATUS[group]),
      answeredOn: answeredOn ?? day(c.connected_on),
    });
  }

  for (const { person: p, lead } of input.people) {
    // Closed without a day: the draft was dropped, not sent.
    if (p.stage === "drafted" || (p.stage === "closed" && !p.sent_on && !p.followed_up_on && !p.replied_on)) continue;
    const replied = p.stage === "replied" || !!p.replied_on;
    const followedUp = p.stage === "followed_up" || !!p.followed_up_on;
    addEmail(
      {
        key: `email:${p.id}`,
        contactId: null,
        name: p.name,
        title: p.role,
        company: lead.company,
        url: p.profile_url,
        sentOn: day(p.sent_on),
        status: replied ? "replied" : p.stage === "closed" || p.stage === "no_response" ? p.stage : followedUp ? "followed_up" : "no_answer",
        answeredOn: day(p.replied_on),
      },
      lead.company_key,
      followedUp,
      replied,
    );
  }

  const inviteDays = invites.flatMap(i => i.on ?? []),
    emailDays = emails.flatMap(e => e.on ?? []);
  const inviteWeeks = new Map(weeksOf(inviteDays, today).map(week => [week, { week, sent: 0, ...noGroups() }]));
  for (const { on, group } of invites) {
    const w = on === null ? undefined : inviteWeeks.get(weekOf(on));
    if (!w) continue;
    w.sent++;
    w[group]++;
  }
  const emailWeeks = new Map(weeksOf(emailDays, today).map(week => [week, { week, sent: 0, replied: 0 }]));
  for (const { on, replied } of emails) {
    const w = on === null ? undefined : emailWeeks.get(weekOf(on));
    if (!w) continue;
    w.sent++;
    if (replied) w.replied++;
  }

  return {
    day: today,
    checkedOn,
    linkedin: { ...steps, groups, covered, acceptedCovered, known, undated: invites.length - inviteDays.length, weeks: [...inviteWeeks.values()] },
    email: { ...email, weeks: [...emailWeeks.values()] },
    companies: [...companies.values()].sort((a, b) => b.people - a.people || b.invites - a.invites || a.company.localeCompare(b.company)),
    people: rows.sort((a, b) => (b.sentOn ?? "").localeCompare(a.sentOn ?? "") || a.name.localeCompare(b.name)),
  };
}
