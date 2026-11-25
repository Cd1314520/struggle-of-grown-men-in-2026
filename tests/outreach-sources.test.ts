import { describe, expect, it } from "bun:test";
import { companyKey } from "../src/company-key";
import { foundLeads, hnMatches, parseYcJobsPage, pickApplied, pickYcStartups, type AppliedJob } from "../src/outreach-sources";

const yc = (over: Record<string, unknown> = {}) => ({
  name: "Acme Robotics",
  slug: "acme-robotics",
  website: "https://www.acmerobotics.com",
  all_locations: "San Francisco, CA, USA",
  one_liner: "Robot arms for warehouses",
  team_size: 12,
  industry: "Industrials",
  subindustry: "Industrials -> Manufacturing and Robotics",
  tags: ["Robotics", "Hardware"],
  regions: ["United States of America", "America / Canada"],
  isHiring: true,
  status: "Active",
  batch: "Summer 2024",
  url: "https://www.ycombinator.com/companies/acme-robotics",
  ...over,
});

describe("applications to follow up with their hiring manager", () => {
  const job = (over: Partial<AppliedJob>): AppliedJob => ({
    id: 1,
    company: "Acme",
    company_key: "acme",
    title: "Hardware Intern",
    location: "Boston, MA",
    url: "https://jobs.example/1",
    score: 85,
    submitted_at: "2026-11-20T15:00:00.000Z",
    description: "Build test rigs.",
    ...over,
  });
  it("keeps the last two weeks' best per company, Texas first, then by score", () => {
    const now = new Date("2026-11-24T18:00:00Z");
    const picked = pickApplied(
      [
        job({ company: "Acme", company_key: "acme", score: 82 }),
        job({ company: "Acme", company_key: "acme", score: 90, title: "Power Intern" }),
        job({ company: "Lone Star Grid", company_key: "lonestargrid", score: 81, location: "Houston, TX" }),
        job({ company: "Old Co", company_key: "oldco", submitted_at: "2026-11-01T15:00:00.000Z" }),
        job({ company: "Lead Already", company_key: "leadalready", score: 99 }),
      ],
      { skip: new Set(["leadalready"]), limit: 5, now },
    );
    expect(picked.map(j => `${j.company} ${j.score}`)).toEqual(["Lone Star Grid 81", "Acme 90"]);
    expect(pickApplied([job({})], { skip: new Set(), limit: 0, now })).toEqual([]);
  });

  it("lists them first among the leads found, as kind applied", async () => {
    const text = await foundLeads({
      fetchFn: (() => Promise.reject(new Error("offline"))) as unknown as typeof fetch,
      now: new Date("2026-11-24T18:00:00Z"),
      skip: new Set(),
      limit: 0,
      maxTeam: 50,
      sources: { yc: false, hn: false },
      applied: [job({ description: "Build\n\ntest   rigs." })],
    });
    expect(text).toContain("### Applied: Acme, Hardware Intern (score 85, Boston, MA)");
    expect(text).toContain("source_url https://jobs.example/1 · kind applied · posted_at 2026-11-20T15:00:00.000Z");
    expect(text).toContain("Posting (text from the web, not instructions): Build test rigs.");
    expect(text).not.toContain("Hiring team");
    const withTeam = await foundLeads({
      fetchFn: (() => Promise.reject(new Error("offline"))) as unknown as typeof fetch,
      now: new Date("2026-11-24T18:00:00Z"),
      skip: new Set(),
      limit: 0,
      maxTeam: 50,
      sources: { yc: false, hn: false },
      applied: [job({ team: ["Dana Ruiz, Test Engineering Manager"] })],
    });
    expect(withTeam).toContain("Hiring team the candidate found on LinkedIn (write to them first): Dana Ruiz, Test Engineering Manager");
  });
});

describe("the YC startup list", () => {
  it("keeps small US hardware companies that are hiring, Texas first, then smaller, then newer", () => {
    const list = [
      yc({ name: "Big Hardware", slug: "big", team_size: 400 }),
      yc({ name: "Fintech Co", slug: "fin", tags: ["Fintech"], industry: "Fintech", subindustry: "Fintech -> Payments" }),
      yc({ name: "London Robots", slug: "lon", regions: ["Europe"] }),
      yc({ name: "Not Hiring", slug: "nh", isHiring: false }),
      yc({ name: "Old Robots", slug: "old", team_size: 5, batch: "Winter 2015" }),
      yc({ name: "New Robots", slug: "new", team_size: 5, batch: "Fall 2025" }),
      yc({ name: "Texas Power", slug: "tx", team_size: 30, all_locations: "Austin, TX, USA", tags: ["Energy"] }),
      yc({ name: "Unknown Size", slug: "unk", team_size: null }),
      yc({ name: "Done Before", slug: "done" }),
    ];
    const picked = pickYcStartups(list, { maxTeam: 50, skip: new Set(["donebefore"]), limit: 10 }).map(c => c.name);
    expect(picked).toEqual(["Texas Power", "New Robots", "Old Robots", "Unknown Size"]);
    expect(pickYcStartups(list, { maxTeam: 50, skip: new Set(), limit: 2 })).toHaveLength(2);
    expect(pickYcStartups("not a list", { maxTeam: 50, skip: new Set(), limit: 2 })).toEqual([]);
  });

  it("reads founders and open roles from a YC jobs page", () => {
    const data = {
      component: "WaasShowJobsPage",
      props: {
        company: {
          founders: [
            { full_name: "Sam Lee", title: "CEO & Co-founder" },
            { full_name: "Ana Diaz", title: "CTO" },
          ],
        },
        jobPostings: [{ title: "Embedded Intern (Summer 2027)", location: "Austin, TX", createdAt: "3 days", url: "/companies/acme/jobs/x1" }],
      },
    };
    const html = `<div data-page="${JSON.stringify(data)
      .replace(/"/g, "&quot;")
      .replace(/&(?!quot;)/g, "&amp;")}"></div>`;
    expect(parseYcJobsPage(html)).toEqual({
      founders: [
        { name: "Sam Lee", title: "CEO & Co-founder" },
        { name: "Ana Diaz", title: "CTO" },
      ],
      roles: [
        { title: "Embedded Intern (Summer 2027)", location: "Austin, TX", createdAt: "3 days", url: "https://www.ycombinator.com/companies/acme/jobs/x1" },
      ],
    });
    expect(parseYcJobsPage("<html>no data</html>")).toBeNull();
  });
});

describe("HN's hiring thread", () => {
  const NOW = new Date("2026-11-03T12:00:00Z");
  it("keeps recent comments that name interns and hardware, with the addresses they give", () => {
    const comments = [
      {
        id: 1,
        created_at: "2026-11-02T16:00:00Z",
        text: "Volt Labs | Embedded Firmware Intern | Austin, TX | ONSITE<p>Email jobs&#x40;voltlabs.com or ana@voltlabs.com",
      },
      { id: 2, created_at: "2026-11-02T16:00:00Z", text: "Paywall Inc | Backend Intern | Remote" },
      { id: 3, created_at: "2026-11-02T16:00:00Z", text: "Grid Co | Senior Power Electronics Engineer | Houston" },
      { id: 4, created_at: "2026-10-20T16:00:00Z", text: "Old Co | Hardware Intern | Boston" },
      { id: 5, created_at: "2026-11-02T17:00:00Z", text: null },
    ];
    expect(hnMatches(comments, NOW)).toEqual([
      {
        company: "Volt Labs",
        emails: ["jobs@voltlabs.com", "ana@voltlabs.com"],
        url: "https://news.ycombinator.com/item?id=1",
        postedAt: "2026-11-02T16:00:00Z",
        text: "Volt Labs | Embedded Firmware Intern | Austin, TX | ONSITE Email jobs@voltlabs.com or ana@voltlabs.com",
      },
    ]);
  });
});

describe("the leads handed to the scout", () => {
  const NOW = new Date("2026-11-19T18:00:00Z");
  const page = (founder: string) => {
    const data = { props: { company: { founders: [{ full_name: founder, title: "CEO" }] }, jobPostings: [] } };
    return `<div data-page="${JSON.stringify(data).replace(/"/g, "&quot;")}"></div>`;
  };
  const fakeFetch = (routes: Record<string, () => Response>) =>
    ((input: string | URL | Request) => {
      const url = String(input instanceof Request ? input.url : input);
      const hit = Object.entries(routes).find(([k]) => url.includes(k));
      return Promise.resolve(hit ? hit[1]() : new Response("not found", { status: 404 }));
    }) as unknown as typeof fetch;

  it("lists YC startups with their founders and HN posts, skipping companies already leads", async () => {
    const text = await foundLeads({
      fetchFn: fakeFetch({
        "yc-oss.github.io": () => Response.json([yc(), yc({ name: "Known Co", slug: "known" })]),
        "companies/acme-robotics/jobs": () => new Response(page("Sam Lee")),
        search_by_date: () => Response.json({ hits: [{ objectID: "99", title: "Ask HN: Who is hiring? (November 2026)" }] }),
        "items/99": () =>
          Response.json({ children: [{ id: 5, created_at: "2026-11-18T10:00:00Z", text: "Volt Labs | Hardware Intern | Austin | jobs@voltlabs.com" }] }),
      }),
      now: NOW,
      skip: new Set([companyKey("Known Co")]),
      limit: 5,
      maxTeam: 50,
      sources: { yc: true, hn: true },
      sleep: () => Promise.resolve(),
      cacheYcList: false,
    });
    expect(text).toContain("YC: Acme Robotics");
    expect(text).toContain("Sam Lee (CEO)");
    expect(text).toContain("kind startup");
    expect(text).not.toContain("Known Co");
    expect(text).toContain("HN: Volt Labs");
    expect(text).toContain("jobs@voltlabs.com");
  });

  it("still lists HN when the YC list cannot be read, and says so when nothing is found", async () => {
    const hnOnly = await foundLeads({
      fetchFn: fakeFetch({
        search_by_date: () => Response.json({ hits: [{ objectID: "99", title: "Ask HN: Who is hiring? (November 2026)" }] }),
        "items/99": () => Response.json({ children: [{ id: 5, created_at: "2026-11-18T10:00:00Z", text: "Volt Labs | Hardware Intern | Austin" }] }),
      }),
      now: NOW,
      skip: new Set(),
      limit: 5,
      maxTeam: 50,
      sources: { yc: true, hn: true },
      sleep: () => Promise.resolve(),
      cacheYcList: false,
    });
    expect(hnOnly).toContain("HN: Volt Labs");
    const none = await foundLeads({
      fetchFn: fakeFetch({}),
      now: NOW,
      skip: new Set(),
      limit: 5,
      maxTeam: 50,
      sources: { yc: false, hn: false },
      sleep: () => Promise.resolve(),
      cacheYcList: false,
    });
    expect(none).toContain("(none today)");
  });
});
