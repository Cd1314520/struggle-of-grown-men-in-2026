import { describe, expect, it } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import type { OutreachItem, OutreachState } from "../../../src/api-types";
import type { Lead, Person } from "../../../src/leads";
import { copyRefusal, emailToCopy, Panel } from "./index";

const person = {
  id: 1,
  lead_id: 7,
  name: "Sam Lee",
  role: "CEO",
  profile_url: null,
  email: "sam@example.com",
  email_source: "public",
  email_confidence: "high",
  promoted: 0,
  subject: "Summer 2027 internship",
  body: "Hi Sam",
  followup_body: "Following up",
  stage: "drafted",
  drafted_on: "2026-11-18",
  sent_on: null,
  followed_up_on: null,
  replied_on: null,
  updated_at: "2026-11-18 18:00:00",
} as Person;
const lead = { id: 7, kind: "seed", company: "Acme", source_url: "https://news.example.com/1", what_they_do: "", why_fit: "" } as Lead;

// Each button's label, and whether it can be clicked.
const buttons = (item: OutreachItem, followUp = false) =>
  Object.fromEntries(
    [...renderToStaticMarkup(<Panel item={item} followUp={followUp} />).matchAll(/<button([^>]*)>(.*?)<\/button>/g)].map(([, attrs = "", inner = ""]) => [
      inner.replace(/<[^>]+>/g, "").trim(),
      !/\sdisabled=""/.test(attrs),
    ]),
  );

describe("an Early outreach email on the page", () => {
  it("can be copied and marked sent as a plain draft", () => {
    expect(buttons({ person, lead })).toMatchObject({ "Copy email": true, "Mark sent": true });
  });

  it("cannot be copied or marked sent while the app is sending it or may have sent it", () => {
    const at = "2026-11-18T18:00:00Z";
    for (const item of [
      { person, lead, unsure: at, sending: true as const },
      { person, lead, unsure: at },
    ]) {
      expect(buttons(item)).toMatchObject({ "Copy email": false, "Mark sent": false });
      expect(buttons({ ...item, person: { ...person, stage: "sent" } }, true)).toMatchObject({ "Copy email": false, "Mark follow-up sent": false });
    }
    const sending = renderToStaticMarkup(<Panel item={{ person, lead, unsure: at, sending: true }} followUp={false} />);
    expect(sending).toContain("The app is sending this email");
    expect(sending).not.toContain("may have gone out already");
    expect(renderToStaticMarkup(<Panel item={{ person, lead, unsure: at }} followUp={false} />)).toContain("may have gone out already");
  });

  it("cannot be copied as a follow-up before the follow-up is drafted", () => {
    const sent = { ...person, stage: "sent", followup_body: null } as Person;
    expect(buttons({ person: sent, lead }, true)).toMatchObject({ "Copy email": false });
    expect(emailToCopy(sent, true)).toBeNull();
    expect(emailToCopy({ ...sent, followup_body: "Following up" }, true)).toEqual({ text: "Following up", hold: true });
  });

  it("is held from the app's sending only when it is the one the app may send next", () => {
    expect(emailToCopy(person, false)).toEqual({ text: "Summer 2027 internship\n\nHi Sam", hold: true });
    // A sent email whose follow-up is not due: copying it says nothing about the follow-up.
    for (const stage of ["sent", "followed_up", "replied", "closed"] as const) expect(emailToCopy({ ...person, stage }, false)?.hold).toBe(false);
  });

  it("is not copied from a page opened before the app claimed it", () => {
    const state = (item: OutreachItem) => ({ today: [item], followUps: [], checkFirst: [], waiting: [], replied: [], done: [] }) as unknown as OutreachState;
    expect(copyRefusal(state({ person, lead }), person)).toBeNull();
    expect(copyRefusal(state({ person, lead, unsure: "2026-11-18T18:00:00Z", sending: true }), person)).toContain("sending");
    expect(copyRefusal(state({ person: { ...person, stage: "sent" }, lead }), person)).toContain("marked");
    expect(copyRefusal(state({ person: { ...person, id: 2 }, lead }), person)).toContain("gone");
  });
});
