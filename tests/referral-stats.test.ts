import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, setSystemTime } from "bun:test";
import type { ReferralStats } from "../src/api-types";
import { db, kvGet, kvSet } from "../src/db";
import type { Person } from "../src/leads";
import { importLinkedInExport } from "../src/outreach";
import { isDay, referralStats, weekOf } from "../src/referral-stats";
import { referralStore, type Contact } from "../src/referrals";
import { Scheduler } from "../src/scheduler";
import { createHandler } from "../src/server";

let n = 0;
const contact = (c: Partial<Contact>): Contact => ({
  id: ++n,
  name: `Person ${n}`,
  title: "Engineer",
  company: "Fictional Labs",
  company_key: (c.company ?? "Fictional Labs").toLowerCase().replace(/ /g, ""),
  profile_url: null,
  email: null,
  relation: "engineer",
  stage: "requested",
  job_id: null,
  job_title: null,
  job_url: null,
  area: null,
  with_note: 0,
  notes: "",
  added_on: "2026-12-01",
  requested_on: null,
  connected_on: null,
  messaged_on: null,
  followed_up_on: null,
  replied_on: null,
  referred_on: null,
  closed_on: null,
  legacy_id: null,
  created_at: "",
  updated_at: "",
  ...c,
});
const cold = (p: Partial<Person>, company = "Acme") => ({
  person: {
    id: ++n,
    lead_id: 1,
    name: `Person ${n}`,
    role: "CEO",
    profile_url: null,
    email: `p${n}@example.com`,
    stage: "sent",
    drafted_on: "2026-12-01",
    sent_on: null,
    followed_up_on: null,
    replied_on: null,
    ...p,
  } as Person,
  lead: { company, company_key: company.toLowerCase() },
});
const run = (contacts: Contact[], people: ReturnType<typeof cold>[] = [], checkedOn: string | null = null, today = "2026-12-20"): ReferralStats =>
  referralStats({ contacts, people, checkedOn, today });

describe("referral stats", () => {
  it("is all zeros with nothing sent, and leaves drafts out", () => {
    const empty = run([]);
    expect(empty.linkedin).toMatchObject({ invites: 0, accepted: 0, covered: 0, weeks: [] });
    expect(empty.email).toEqual({ sent: 0, followedUp: 0, replied: 0, weeks: [] });
    expect(empty.companies).toEqual([]);
    // A draft, a draft closed unsent, and a connection nobody has written to.
    const quiet = run(
      [
        contact({ stage: "drafted" }),
        contact({ stage: "closed", closed_on: "2026-12-10" }),
        contact({ stage: "connected", relation: "connection", connected_on: "2026-12-01" }),
      ],
      [cold({ stage: "drafted" }), cold({ stage: "closed" })],
      "2026-12-15",
    );
    expect(quiet).toEqual({ ...run([]), checkedOn: "2026-12-15" });
  });

  it("tells an unanswered invite sent by the check from one sent after it", () => {
    const contacts = [
      contact({ requested_on: "2026-12-09" }),
      contact({ requested_on: "2026-12-10" }),
      contact({ requested_on: "2026-12-11" }),
      contact({ stage: "connected", requested_on: "2026-12-10", connected_on: "2026-12-12" }),
    ];
    const checked = run(contacts, [], "2026-12-10");
    expect(checked.linkedin).toMatchObject({
      invites: 4,
      accepted: 1,
      covered: 3,
      acceptedCovered: 1,
      groups: { accepted: 1, declined: 0, noAnswer: 2, notChecked: 1 },
    });
    expect(checked.people.map(p => p.status).sort()).toEqual(["accepted", "no_answer", "no_answer", "not_checked"]);
    // Never checked: nothing to take a rate of, though one acceptance is known.
    expect(run(contacts).linkedin).toMatchObject({ accepted: 1, covered: 0, acceptedCovered: 0, groups: { accepted: 1, noAnswer: 0, notChecked: 3 } });
  });

  it("leaves an acceptance of an invite sent after the check out of the rate", () => {
    const s = run(
      [contact({ requested_on: "2026-12-01" }), contact({ stage: "connected", requested_on: "2026-12-14", connected_on: "2026-12-15" })],
      [],
      "2026-12-10",
    );
    expect(s.linkedin).toMatchObject({ accepted: 1, covered: 1, acceptedCovered: 0 });
  });

  it("counts a step from its day or from a later stage", () => {
    const s = run(
      [
        contact({ stage: "replied", requested_on: "2026-12-01", replied_on: "2026-12-05" }), // no connected day
        contact({ stage: "referred", requested_on: "2026-12-01", connected_on: "2026-12-02", referred_on: "2026-12-09" }),
        contact({ stage: "closed", requested_on: "2026-12-01", connected_on: "2026-12-03", closed_on: "2026-12-10" }),
        contact({ stage: "followed_up" }), // no days at all
      ],
      [],
      "2026-12-10",
    );
    expect(s.linkedin).toMatchObject({ invites: 4, accepted: 4, messaged: 3, replied: 2, referred: 1, undated: 1, covered: 3 });
    expect(Object.fromEntries(s.people.map(p => [p.status, p.answeredOn]))).toEqual({
      replied: "2026-12-05",
      referred: "2026-12-09",
      closed: "2026-12-03",
      messaged: null,
    });
  });

  it("does not take a decline for an acceptance, nor for silence", () => {
    const s = run(
      [
        contact({ stage: "declined", requested_on: "2026-12-01", closed_on: "2026-12-04" }),
        contact({ stage: "declined", requested_on: "2026-12-01", connected_on: "2026-12-02", closed_on: "2026-12-04" }),
        contact({ stage: "no_response", requested_on: "2026-12-12", closed_on: "2026-12-19" }),
      ],
      [],
      "2026-12-10",
    );
    expect(s.linkedin).toMatchObject({ accepted: 1, covered: 2, groups: { accepted: 1, declined: 1, noAnswer: 1, notChecked: 0 } });
    expect(s.people.filter(p => p.status === "declined").map(p => p.answeredOn)).toEqual(["2026-12-04", "2026-12-04"]);
  });

  it("keeps people who were connections already out of the invites, and mailed contacts with the emails", () => {
    const s = run([
      contact({ stage: "replied", relation: "connection", connected_on: "2026-11-01", messaged_on: "2026-12-02", replied_on: "2026-12-03" }),
      contact({ stage: "replied", email: "a@example.com", messaged_on: "2026-12-02", replied_on: "2026-12-04" }),
      contact({ stage: "messaged", email: "b@example.com", requested_on: "2026-12-01", connected_on: "2026-12-02", messaged_on: "2026-12-03" }),
    ]);
    expect(s.linkedin).toMatchObject({ invites: 1, accepted: 1, messaged: 1, replied: 0, known: { messaged: 1, replied: 1, referred: 0 } });
    expect(s.email).toMatchObject({ sent: 1, replied: 1 });
    expect(s.companies).toMatchObject([{ people: 3, invites: 1, messagedKnown: 1, emails: 1, emailReplies: 1 }]);
  });

  it("takes anyone who connected before they were added for a connection already, whatever their relation", () => {
    for (const relation of ["alumni", "engineer", "manager", "recruiter"] as const) {
      const old = { relation, connected_on: "2023-05-01" };
      // Nothing was sent: as if they were still a draft.
      expect(run([contact({ ...old, stage: "connected" }), contact({ ...old, stage: "closed", closed_on: "2026-12-05" })], [], "2026-12-10")).toEqual({
        ...run([]),
        checkedOn: "2026-12-10",
      });
      const messaged = run([contact({ ...old, stage: "messaged", messaged_on: "2026-12-02" })], [], "2026-12-10");
      expect(messaged.linkedin).toMatchObject({ invites: 0, accepted: 0, covered: 0, undated: 0, known: { messaged: 1, replied: 0, referred: 0 } });
      expect(messaged.people).toMatchObject([{ status: "messaged", sentOn: "2026-12-02" }]);
    }
    // An invite on record, or a connection made since they were added, is an acceptance.
    const accepted = run([
      contact({ stage: "connected", requested_on: "2026-11-20", connected_on: "2026-11-25" }),
      contact({ stage: "connected", connected_on: "2026-12-01" }),
    ]);
    expect(accepted.linkedin).toMatchObject({ invites: 2, accepted: 2, undated: 1, known: { messaged: 0 } });
  });

  it("goes by the network's day for a contact marked connected by hand", () => {
    const c = contact({ stage: "connected", relation: "alumni", connected_on: "2026-12-05" });
    const mailed = contact({ stage: "messaged", email: "c@example.com", messaged_on: "2026-12-05" });
    const s = referralStats({
      contacts: [c, mailed],
      people: [],
      network: new Map([c, mailed].map(x => [x.id, "2023-05-01"])),
      checkedOn: "2026-12-10",
      today: "2026-12-20",
    });
    expect(s.linkedin).toMatchObject({ invites: 0, accepted: 0, covered: 0, known: { messaged: 0 } });
    expect(s.email.sent).toBe(1); // still written to by email
    expect(s.people).toHaveLength(1);
  });

  it("counts cold emails apart from LinkedIn", () => {
    const s = run(
      [],
      [
        cold({ sent_on: "2026-12-01" }),
        cold({ stage: "followed_up", sent_on: "2026-12-01", followed_up_on: "2026-12-08" }),
        cold({ stage: "replied", sent_on: "2026-12-15", followed_up_on: "2026-12-16", replied_on: "2026-12-17" }),
        cold({ stage: "no_response", sent_on: "2026-12-01" }),
      ],
    );
    expect(s.linkedin.invites).toBe(0);
    expect(s.email).toEqual({
      sent: 4,
      followedUp: 2,
      replied: 1,
      weeks: [
        { week: "2026-11-30", sent: 3, replied: 0 },
        { week: "2026-12-07", sent: 0, replied: 0 },
        { week: "2026-12-14", sent: 1, replied: 1 },
      ],
    });
    expect(s.people.map(p => [p.status, p.contactId])).toEqual([
      ["replied", null],
      ["no_answer", null],
      ["followed_up", null],
      ["no_response", null],
    ]);
  });

  it("lists weeks by Monday across a year end, empty ones too, up to this week", () => {
    expect(["2026-12-28", "2027-01-01", "2027-01-03", "2027-01-04"].map(weekOf)).toEqual(["2026-12-28", "2026-12-28", "2026-12-28", "2027-01-04"]);
    const s = run(
      [contact({ requested_on: "2026-12-27" }), contact({ requested_on: "2026-12-31" }), contact({ requested_on: "2027-01-03" })],
      [],
      "2026-12-31",
      "2027-01-12",
    );
    expect(s.linkedin.weeks.map(w => [w.week, w.sent, w.noAnswer, w.notChecked])).toEqual([
      ["2026-12-21", 1, 1, 0],
      ["2026-12-28", 2, 1, 1],
      ["2027-01-04", 0, 0, 0],
      ["2027-01-11", 0, 0, 0],
    ]);
  });

  it("puts the most contacted company first and the last sent person first", () => {
    const s = run(
      [
        contact({ company: "Beta", requested_on: "2026-12-01" }),
        contact({ company: "Gamma", requested_on: "2026-12-03" }),
        contact({ company: "Gamma", requested_on: "2026-12-02" }),
      ],
      [cold({ sent_on: "2026-12-04" })],
    );
    expect(s.companies.map(c => [c.company, c.people])).toEqual([
      ["Gamma", 2],
      ["Beta", 1],
      ["Acme", 1],
    ]);
    expect(s.people.map(p => p.sentOn)).toEqual(["2026-12-04", "2026-12-03", "2026-12-02", "2026-12-01"]);
  });
});

describe("the day LinkedIn answers were last checked", () => {
  const KEY = "referrals.answersCheckedOn";
  const store = referralStore(db);
  const handle = createHandler(new Scheduler());
  const call = async (path: string, body?: unknown) => {
    const res = await handle(new Request(`http://localhost/api/referrals/${path}`, body === undefined ? {} : { method: "POST", body: JSON.stringify(body) }));
    return { status: res.status, body: (await res.json()) as Record<string, unknown> };
  };
  const ids: number[] = [];
  const add = (days: { requested_on: string }) => {
    const id = store.addContact({
      name: `Taylor Example ${ids.length}`,
      company: "Fictional Labs",
      relation: "engineer",
      added_on: "2026-11-01",
      stage: "requested",
      days,
    });
    ids.push(id);
    return id;
  };
  beforeAll(() => {
    setSystemTime(new Date("2026-12-20T18:00:00Z"));
  });
  afterAll(() => {
    setSystemTime();
  });
  // The test files of a run share one database.
  const clear = () => {
    db.run("DELETE FROM kv WHERE key = ?", [KEY]);
    db.run("DELETE FROM referral_imports");
    db.run("DELETE FROM referral_connections");
  };
  beforeEach(clear);
  afterEach(() => {
    clear();
    for (const id of ids.splice(0)) store.removeContact(id);
  });

  it("takes only a real day that is not in the future", async () => {
    expect(["2026-02-29", "2026-13-01", "2026-1-1", "", null, 20261201].map(isDay)).toEqual([false, false, false, false, false, false]);
    expect(isDay("2028-02-29")).toBe(true);
    for (const on of ["2026-12-21", "2026-11-31", "yesterday", undefined, 5]) expect((await call("checked", { on })).status).toBe(400);
    expect(kvGet(KEY)).toBeNull();
    expect(await call("checked", { on: "2026-12-20" })).toEqual({ status: 200, body: { checkedOn: "2026-12-20" } });
    expect((await call("stats")).body).toMatchObject({ checkedOn: "2026-12-20", day: "2026-12-20" });
  });

  it("moves forward with an export that lists connections, never back", () => {
    const connections = new TextEncoder().encode("First Name,Last Name,URL,Email Address,Company,Position,Connected On\nJo,Example,,,Acme,CEO,01 Dec 2026\n");
    const read = (name: string, bytes = connections) => {
      importLinkedInExport(name, bytes, null);
      return kvGet(KEY);
    };
    expect(read("messages_12-18-2026.csv", new TextEncoder().encode("FROM,SENDER PROFILE URL,TO,DATE\n"))).toBeNull();
    expect(read("Connections_12-10-2026.csv")).toBe("2026-12-10");
    expect(read("Connections_12-05-2026.csv")).toBe("2026-12-10");
    expect(read("Connections_12-15-2026.csv")).toBe("2026-12-15");
    expect(read("Connections_12-30-2026.csv")).toBe("2026-12-15"); // a day still to come
    kvSet(KEY, "2026-12-19");
    expect(read("Connections_12-18-2026.csv")).toBe("2026-12-19");
  });

  it("does not count a draft an export shows was a connection already, nor one marked connected by hand", async () => {
    const draft = (name: string) => {
      const id = store.addContact({ name, company: "Fictional Labs", relation: "alumni", added_on: "2026-12-01" });
      ids.push(id);
      return id;
    };
    const before = (await call("stats")).body as unknown as ReferralStats;
    const [exported, byHand] = [draft("Robin Sample"), draft("Casey Sample")];
    expect((await call(`contacts/${byHand}`, { op: "stage", stage: "connected" })).status).toBe(200);
    importLinkedInExport(
      "Connections_12-10-2026.csv",
      new TextEncoder().encode(
        "First Name,Last Name,URL,Email Address,Company,Position,Connected On\nRobin,Sample,,,Fictional Labs,Engineer,01 May 2023\nCasey,Sample,,,Fictional Labs,Engineer,01 May 2023\n",
      ),
      null,
    );
    expect(store.contact(exported)).toMatchObject({ stage: "connected", connected_on: "2023-05-01", requested_on: null });
    expect(store.contact(byHand)).toMatchObject({ stage: "connected", connected_on: "2026-12-20" });
    const after = (await call("stats")).body as unknown as ReferralStats;
    expect(after.linkedin.invites).toBe(before.linkedin.invites);
    expect(after.people).toEqual(before.people);
    expect(after.companies).toEqual(before.companies);
  });

  it("records the day a stage happened when given one, and today otherwise", async () => {
    const id = add({ requested_on: "2026-12-05" });
    const stage = (body: Record<string, unknown>) => call(`contacts/${id}`, { op: "stage", ...body });
    for (const on of ["2026-12-04", "2026-12-21", "2026-12-32", "", null, 7]) expect((await stage({ stage: "connected", on })).status).toBe(409);
    expect(store.contact(id)).toMatchObject({ stage: "requested", connected_on: null });
    expect((await stage({ stage: "connected", on: "2026-12-05" })).status).toBe(200);
    expect(store.contact(id)).toMatchObject({ stage: "connected", requested_on: "2026-12-05", connected_on: "2026-12-05" });
    expect((await stage({ stage: "messaged" })).status).toBe(200);
    expect(store.contact(id)).toMatchObject({ stage: "messaged", messaged_on: "2026-12-20" });
    // The invite's own day may be corrected to an earlier one.
    expect((await stage({ stage: "requested", on: "2026-12-01" })).status).toBe(200);
    expect(store.contact(id)?.requested_on).toBe("2026-12-01");
  });
});
