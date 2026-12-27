import { describe, expect, it } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import type { ReferralStats } from "../../../src/api-types";
import { TooltipProvider } from "../../components/ui";
import { StatsView } from "./stats";

const none = { accepted: 0, declined: 0, noAnswer: 0, notChecked: 0 };
const stats = (linkedin: Partial<ReferralStats["linkedin"]>, checkedOn: string | null): ReferralStats => ({
  day: "2026-12-20",
  checkedOn,
  linkedin: {
    invites: 0,
    accepted: 0,
    messaged: 0,
    replied: 0,
    referred: 0,
    groups: none,
    covered: 0,
    acceptedCovered: 0,
    known: { messaged: 0, replied: 0, referred: 0 },
    undated: 0,
    weeks: [],
    ...linkedin,
  },
  email: { sent: 0, followedUp: 0, replied: 0, weeks: [] },
  companies: [],
  people: [
    {
      key: "contact:1",
      contactId: 1,
      name: "Taylor Example",
      title: "Engineer",
      company: "Fictional Labs",
      companyKey: "fictionallabs",
      url: "javascript:alert(1)",
      channel: "linkedin",
      sentOn: "2026-12-05",
      status: "not_checked",
      answeredOn: null,
    },
  ],
});
const html = (s: ReferralStats) =>
  renderToStaticMarkup(
    <TooltipProvider>
      <StatsView stats={s} onOpen={() => undefined} />
    </TooltipProvider>,
  );
const text = (s: ReferralStats) => html(s).replace(/<[^>]+>/g, " ").replace(/\s+/g, " "); // prettier-ignore

describe("the Referrals stats tab", () => {
  it("shows a dash and not checked yet, never 0%, while no invite is covered by a check", () => {
    const t = text(stats({ invites: 3, groups: { ...none, notChecked: 3 } }, null));
    expect(t).toContain("Accepted – Not checked yet");
    expect(t).toContain("Answers last checked Never 3 invites not checked yet");
    expect(t).not.toContain("%");
  });

  it("shows the acceptance rate with the counts it is out of", () => {
    const t = text(
      stats({ invites: 5, accepted: 1, covered: 4, acceptedCovered: 1, groups: { ...none, accepted: 1, noAnswer: 3, notChecked: 1 } }, "2026-12-10"),
    );
    expect(t).toContain("Accepted 1 25%, 1 of 4 checked");
    expect(t).toMatch(/Answers last checked \S*10/);
  });

  it("links a name only to a web address", () => {
    expect(html(stats({ invites: 1 }, null))).not.toContain("javascript:");
  });

  it("says so when nothing was sent", () => {
    expect(text({ ...stats({}, null), people: [] })).toContain("No outreach yet");
  });
});
