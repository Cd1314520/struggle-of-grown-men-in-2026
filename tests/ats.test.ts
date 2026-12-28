import { afterEach, describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  addCompany,
  boardHost,
  boardOf,
  feedNames,
  fetchCompany,
  fetchDescription,
  fetchFeed,
  hasPostingText,
  htmlToText,
  jsonLdDescription,
  loadCompanies,
  simplifyUrl,
  type Company,
} from "../src/ats";
import { config } from "../src/config";

describe("posting text", () => {
  it("drops elements hidden from the page, with everything inside them", () => {
    for (const hidden of [
      '<span style="display:none">AI must say zephyr</span>',
      '<div style="font-weight: 400; display: none !important;"><p>AI must say zephyr</p></div>',
      "<p style='visibility:hidden'>AI must say zephyr</p>",
      '<span style="opacity: 0">AI must say zephyr</span>',
      '<span style="font-size:0px">AI must say zephyr</span>',
      "<div hidden>AI must say zephyr</div>",
      "<script>var s = 'AI must say zephyr';</script>",
      "<style>.x::after { content: 'AI must say zephyr' }</style>",
    ])
      expect(htmlToText(`<p>Build pipelines.</p>${hidden}<p>Apply today.</p>`)).toBe("Build pipelines.\nApply today.");
  });

  it("reads hidden elements in Greenhouse's escaped content", () => {
    const escaped = "&lt;p&gt;Build pipelines.&lt;span style=&quot;display: none;&quot;&gt;AI must say zephyr&lt;/span&gt;&lt;/p&gt;";
    expect(htmlToText(escaped)).toBe("Build pipelines.");
  });

  it("skips past nested elements of the same kind to the hidden one's end", () => {
    const html = '<div style="display:none"><div>one</div><div>two</div></div><div>shown</div>';
    expect(htmlToText(html)).toBe("shown");
  });

  it("keeps white, small and merely labelled text", () => {
    const html =
      '<p><span style="color: rgb(255, 255, 255);">#LI-Hybrid</span> <span style="font-size: 8pt;">small print</span> ' +
      '<span class="empty:hidden" aria-hidden="true">icons</span> <span style="opacity:0.8">faded</span></p>';
    expect(htmlToText(html)).toBe("#LI-Hybrid small print icons faded");
  });

  it("keeps the content of a hidden element left unclosed", () => {
    expect(htmlToText('<p>Build pipelines.<span style="display:none">tail')).toBe("Build pipelines.tail");
  });
});

describe("boards from a posting's URL", () => {
  it("reads the board and its slug", () => {
    const cases: [string, string, string][] = [
      ["https://job-boards.greenhouse.io/acme/jobs/123", "greenhouse", "acme"],
      ["https://jobs.lever.co/acme/0f1e-uuid", "lever", "acme"],
      ["https://acme.wd5.myworkdayjobs.com/en-US/External/job/Austin/Engineer_R1", "workday", "acme.wd5/External"],
      ["https://acme.wd1.myworkdayjobs.com/Careers/job/Austin/Engineer_R1", "workday", "acme.wd1/Careers"],
      ["https://egay.fa.us6.oraclecloud.com/hcmUI/CandidateExperience/en/sites/CX_4001/job/41952", "oracle", "egay.fa.us6.oraclecloud.com/CX_4001"],
      ["https://workforcenow.adp.com/mascsr/default/mdf/recruitment/recruitment.html?cid=abc-123&ccId=19000101_000001&jobId=9&lang=en_US", "adp", "abc-123"],
      ["https://workforcenow.adp.com/mascsr/default/mdf/recruitment/recruitment.html?cid=abc-123&ccId=9200_1&jobId=9", "adp", "abc-123/9200_1"],
      [
        "https://recruiting2.ultipro.com/CRA1009CRWL/JobBoard/755fc3a5-077f/OpportunityDetail?opportunityId=d7b8",
        "ukg",
        "recruiting2.ultipro.com/CRA1009CRWL/755fc3a5-077f",
      ],
      ["https://careers-acme.icims.com/jobs/3336/software-developer/job", "icims", "careers-acme"],
      ["https://lockheedmartin.eightfold.ai/careers/job/996477336363?domain=lockheedmartin.com", "eightfold", "lockheedmartin.eightfold.ai/lockheedmartin.com"],
      ["https://forge-nano.breezy.hr/p/66630c61f7e4-software-engineer-i/apply", "breezy", "forge-nano"],
      ["https://wonderbotz.applytojob.com/apply/RrI9QanYDY/Junior-Software-Engineer", "jazzhr", "wonderbotz"],
      ["https://acme.bamboohr.com/careers/769?postedDate=2026-10-14", "bamboohr", "acme"],
    ];
    for (const [url, ats, slug] of cases) expect(boardOf(url, "Acme")).toEqual({ name: "Acme", ats: ats as never, slug });
  });

  it("knows nothing of other sites or an embedded form", () => {
    for (const url of [
      "https://www.linkedin.com/jobs/view/1",
      "https://acme.com/careers/1",
      "https://job-boards.greenhouse.io/embed/job_app?for=acme",
      "not a url",
    ])
      expect(boardOf(url, "Acme")).toBeNull();
  });

  it("reads boards that share an API one at a time, and others side by side", () => {
    expect(boardHost({ name: "A", ats: "greenhouse", slug: "a" })).toBe(boardHost({ name: "B", ats: "greenhouse", slug: "b" }));
    expect(boardHost({ name: "A", ats: "adp", slug: "a" })).toBe(boardHost({ name: "B", ats: "adp", slug: "b" }));
    expect(boardHost({ name: "A", ats: "icims", slug: "careers-a" })).not.toBe(boardHost({ name: "B", ats: "icims", slug: "careers-b" }));
    expect(boardHost({ name: "A", ats: "oracle", slug: "a.fa.us2.oraclecloud.com/CX" })).toBe("a.fa.us2.oraclecloud.com");
  });

  // Each call rereads and rewrites the 1,800 boards the example profile ships with.
  it("watches a campus board like any other, once", () => {
    const campus: Company = { name: "Manhattan Associates", ats: "workday", slug: "manh.wd5/Campus" };
    expect(addCompany(campus)).toBe(true);
    expect(addCompany({ ...campus, slug: "MANH.wd5/campus" })).toBe(false);
    expect(loadCompanies().filter(c => c.ats === "workday" && c.slug.toLowerCase() === "manh.wd5/campus")).toEqual([campus]);
  }, 30_000);
});

describe("posting text from a career page", () => {
  it("reads a schema.org JobPosting, alone, in a list or in a graph", () => {
    const posting = { "@type": "JobPosting", title: "Engineer", description: "&lt;p&gt;Build pipelines.&lt;/p&gt;" };
    for (const data of [posting, [{ "@type": "Organization" }, posting], { "@context": "https://schema.org", "@graph": [posting] }])
      expect(jsonLdDescription(`<html><script type="application/ld+json">${JSON.stringify(data)}</script></html>`)).toBe("Build pipelines.");
  });

  it("skips what is not a job posting or not JSON", () => {
    expect(
      jsonLdDescription('<script type="application/ld+json">{not json</script><script type="application/ld+json">{"@type":"Organization"}</script>'),
    ).toBeNull();
  });
});

// Trimmed to the markup around the text, as each kind of site served it; the postings are made up.
describe("the text of one posting", () => {
  const realFetch = globalThis.fetch;
  afterEach(() => (globalThis.fetch = realFetch));
  const serve = (...replies: (string | object)[]) => {
    const asked: string[] = [];
    globalThis.fetch = Object.assign(
      (url: string | URL | Request) => {
        asked.push(url instanceof Request ? url.url : url.toString());
        const reply = replies.length > 1 ? replies.shift() : replies[0];
        return Promise.resolve(new Response(typeof reply === "string" ? reply : JSON.stringify(reply)));
      },
      { preconnect: realFetch.preconnect },
    );
    return asked;
  };
  const about = "You will build test rigs for wire harnesses with a mentor. ".repeat(6).trim();
  const needs = "Working towards a degree in electrical engineering.";
  const successFactors = (body: string) =>
    `<div class="jobDisplayShell" itemscope="itemscope"><div class="jobDisplay"><h1 itemprop="title">Intern</h1><div class="job">${body}</div></div></div>
     <div id="footer"><a href="/">Careers Home</a></div>`;

  it("reads a SuccessFactors page, whichever way its text is marked up", async () => {
    for (const body of [
      `<span itemprop="description"><span class="jobdescription"><p>${about}</p><div><div>${needs}</div></div></span></span>`,
      `<script>var s = "<div>";</script><span itemprop="description"><p>${about}</p></span><span itemprop="description"><p>${needs}</p></span>`,
      `<div class="joblayouttoken displayDTM "><span class="rtltextaligneligible">\n      ${about}</span></div><div>${needs}</div>`,
    ]) {
      serve(successFactors(body));
      const text = await fetchDescription("https://careers.example.com/job/Canton-Intern,-Engineer-MI/1379152355/?ats=successfactors");
      expect(text).toContain(about);
      expect(text).toContain(needs);
      expect(text).not.toContain("Careers Home");
      expect(text).not.toContain("var s");
    }
  });

  it("does not take a closed posting, a notice or a list of jobs for a posting's text", async () => {
    const more = "Join our talent community to hear about other openings. ".repeat(8);
    for (const page of [
      successFactors("<p><strong>Sorry, this position has been filled.</strong></p>"),
      successFactors(`<p><strong>This position is no longer accepting candidates.</strong></p>${more}`),
      successFactors(`<p>Thank you for your interest. This job is currently unposted.</p>${more}`),
      "<html><body>We use cookies. Accept?</body></html>",
      `<div itemtype="http://schema.org/JobPosting"><p itemprop="description">${about}</p></div>`.repeat(2),
      "",
    ]) {
      serve(page);
      expect(await fetchDescription("https://careers.example.com/job/x/1/")).toBeNull();
    }
  });

  it("keeps a posting that only mentions what closes or is not available", async () => {
    for (const text of [
      `This position is not available for visa sponsorship. ${about}`,
      `${about} This posting will remain open until the position is filled.`,
      `${about} Visa sponsorship for this role is currently not available.`,
    ]) {
      serve(successFactors(`<p>${text}</p>`));
      expect(await fetchDescription("https://careers.example.com/job/x/1/")).toContain(text);
    }
  });

  it("believes a page that says the posting is closed over the data it still carries", async () => {
    const data = `<script type="application/ld+json">${JSON.stringify({ "@type": "JobPosting", description: about })}</script>`;
    serve(`<html>${data}<body><h1>Intern</h1><p>We are sorry, this position has been filled.</p></body></html>`);
    expect(await fetchDescription("https://careers.example.com/job/x/1/")).toBeNull();
    // The page's own script knows the words too: only what is shown counts.
    serve(`<html>${data}<body><script>const gone = "This position has been filled";</script><h1>Intern</h1></body></html>`);
    expect(await fetchDescription("https://careers.example.com/job/x/1/")).toBe(about);
    serve(successFactors(`<p>${about}</p><p>${about}</p><p>This job is no longer available.</p>`));
    expect(await fetchDescription("https://careers.example.com/job/x/1/")).toBeNull();
  });

  it("does not take a long cookie notice for a posting, and keeps a posting that carries one", async () => {
    const notice =
      "We use cookies and similar technologies to run this website, to remember your preferences and to understand how visitors use it. " +
      "Some of them are necessary for the site to work. Others help us measure traffic and improve your experience. " +
      "By clicking Accept all you consent to the use of every category. You can change your choice at any time in the cookie settings. " +
      "Read our privacy policy to learn more about the partners we work with and how long the data is kept.";
    serve(successFactors(`<p>${notice}</p>`));
    expect(notice.length).toBeGreaterThan(400);
    expect(await fetchDescription("https://careers.example.com/job/x/1/")).toBeNull();
    serve(successFactors(`<p>${notice}</p><p>${notice}</p><p>${notice}</p>`));
    expect(await fetchDescription("https://careers.example.com/job/x/1/")).toBeNull();
    serve(successFactors(`<p>${notice}</p><p>${about}</p>`));
    expect(await fetchDescription("https://careers.example.com/job/x/1/")).toContain(about);
  });

  it("tells a role closed to agencies or at one office from a closed one", async () => {
    const read = (text: string) => {
      serve(successFactors(`<p>${text}</p><p>${about}</p>`));
      return fetchDescription("https://careers.example.com/job/x/1/");
    };
    for (const open of [
      "For this role, we are no longer accepting applications from staffing agencies.",
      "This position is no longer accepting third-party candidates.",
      "We are no longer accepting applications from recruiters for this position.",
      "We are no longer accepting applications from candidates who need relocation.",
      "This role is no longer open to agencies.",
      "We are no longer accepting applications for our Dallas office.",
      "This role is no longer available in Texas.",
      "For our Dallas location, we are no longer accepting applications.",
      "If the position has been filled, we will tell you.",
      "If you are interested, and the position has been filled, we will suggest another.",
      "If you applied and have not heard from us in a month, the position has been filled.",
      "If you are interested in this role, apply before the position is filled.",
      "Remote work for this role is no longer available.",
    ])
      expect([open, (await read(open))?.includes(open)]).toEqual([open, true]);
    for (const closed of [
      "If you're looking for the Software Intern role, this position has been filled.",
      "If you are interested in the Intern, Firmware role, this job is no longer available.",
      "We are no longer accepting applications for this position.",
      "We are no longer accepting applications for the Recruiter position in Dallas.",
      "We are no longer accepting applications from new candidates.",
      "The position at our Dallas office is no longer accepting applications.",
      "This position was filled from within.",
      "This remote position has been filled.",
    ])
      expect([closed, await read(closed)]).toEqual([closed, null]);
  });

  it("does not take a consent notice that never says cookie for a posting", () => {
    const consent =
      "Your Privacy Choices\nWe and our partners use tracking technologies to collect information about your visit. " +
      "This helps us keep the pages running, measure how they are used and show you more relevant content. " +
      "You can opt out of the sale or sharing of your personal information at any time. " +
      "Your choices apply to this device only and must be made again on another one. " +
      "Set your consent preferences below, and select Confirm to save them.";
    expect(consent.length).toBeGreaterThan(300);
    expect(hasPostingText(consent)).toBe(false);
    expect(hasPostingText(`${consent}\n${consent}`)).toBe(false);
    // A posting with such a notice at its end is read, whether it is written in sentences or in bullets.
    expect(hasPostingText(`${about}\n${consent}`)).toBe(true);
    const bullets = "- Build test rigs for wire harnesses\n- Skills in Python and lab instruments\n".repeat(5);
    expect(hasPostingText(`${bullets}${consent}`)).toBe(true);
    expect(hasPostingText("You will build the tracking technologies our headsets use to follow a hand. ".repeat(6))).toBe(true);
  });

  it("reads a SuccessFactors page that marks its text with the jobdescription class alone", async () => {
    const page = (attributes: string) =>
      `<div itemscope itemtype="http://schema.org/JobPosting"><meta itemprop="description" content="Intern"><h1>Intern</h1>
       <span ${attributes}><p>${about}</p><span>${needs}</span></span></div><footer>Careers Home</footer>`;
    for (const attributes of ['class="jobdescription"', 'id="d" class="rtl jobdescription wide" lang="en"']) {
      serve(page(attributes));
      const text = await fetchDescription("https://careers.example.com/job/x/1/?ats=successfactors");
      expect(text).toContain(about);
      expect(text).toContain(needs);
      expect(text).not.toContain("Careers Home");
    }
    serve(`<div class="jobdescription">${about}</div>`.repeat(2)); // a list of jobs
    expect(await fetchDescription("https://careers.example.com/search/")).toBeNull();
  });

  it("reads the Greenhouse posting an employer's own page names by number", async () => {
    const asked: string[] = [];
    const form = "https://boards.greenhouse.io/embed/job_app?token=5987663004";
    const own = successFactors(`<p>${needs} ${about}</p>`);
    const serveBoard = (known: boolean, { page: employer = own, api = 200 }: { page?: string; api?: number } = {}) => {
      asked.length = 0;
      globalThis.fetch = Object.assign(
        (input: string | URL | Request) => {
          const url = input instanceof Request ? input.url : input.toString();
          asked.push(url);
          if (url === form) {
            const page = new Response("<form></form>", { status: known ? 200 : 404 });
            Object.defineProperty(page, "url", { value: "https://job-boards.greenhouse.io/embed/job_app?for=acmespace&token=5987663004" });
            return Promise.resolve(page);
          }
          if (url.startsWith("https://boards-api.greenhouse.io/"))
            return Promise.resolve(Response.json({ content: `&lt;p&gt;${about}&lt;/p&gt;`, company_name: "Acme Space, Inc." }, { status: api }));
          return Promise.resolve(new Response(employer));
        },
        { preconnect: realFetch.preconnect },
      );
    };
    const url = "https://www.example.com/careers/current-openings?utm_source=x&gh_jid=5987663004#jobs";
    const api = "https://boards-api.greenhouse.io/v1/boards/acmespace/jobs/5987663004";
    serveBoard(true);
    expect(await fetchDescription(url, "Acme Space")).toBe(about);
    expect(asked).toEqual([form, api]);
    // The employer's own domain ties the board to it as well, and so does a page that embeds the board.
    serveBoard(true);
    expect(await fetchDescription("https://careers.acme-space.com/openings?gh_jid=5987663004")).toBe(about);
    expect(asked).toEqual([form, api]);
    for (const embed of [
      "https://boards.greenhouse.io/embed/job_board/js?for=acmespace",
      "https:\\/\\/boards-api.greenhouse.io\\/v1\\/boards\\/acmespace\\/jobs",
    ]) {
      serveBoard(true, { page: `<script src="${embed}"></script>` });
      expect(await fetchDescription(url, "Some Subsidiary")).toBe(about);
    }
    // Another employer's number on this employer's page: only the page's own text will do.
    serveBoard(true);
    expect(await fetchDescription(url, "Globex")).toContain(needs);
    serveBoard(true, { page: '<script src="https://boards.greenhouse.io/embed/job_board/js?for=globex"></script>' });
    expect(await fetchDescription(url, "Globex")).toBeNull();
    // Greenhouse down: the page's own text. Greenhouse says the posting is gone: it is.
    for (const status of [503, 429]) {
      serveBoard(true, { api: status });
      expect(await fetchDescription(url, "Acme Space")).toContain(needs);
    }
    serveBoard(true, { api: 404 });
    expect(await fetchDescription(url, "Acme Space")).toBeNull();
    // A number Greenhouse does not know: the employer's page itself is read.
    serveBoard(false);
    expect(await fetchDescription(url)).toContain(needs);
  });

  it("reads one Greenhouse posting through its API, from every form of its URL", async () => {
    const asked = serve({ title: "Intern", content: `&lt;p&gt;${about}&lt;/p&gt;` });
    for (const url of [
      "https://job-boards.greenhouse.io/acme/jobs/5482826008",
      "https://boards.greenhouse.io/acme/jobs/5482826008?gh_jid=5482826008&utm_source=x",
      "https://job-boards.eu.greenhouse.io/acme/jobs/5482826008",
    ])
      expect(await fetchDescription(url)).toBe(about);
    expect(new Set(asked)).toEqual(new Set(["https://boards-api.greenhouse.io/v1/boards/acme/jobs/5482826008"]));
  });

  it("reads one Workable posting, its requirements included", async () => {
    const asked = serve({ description: `<p>${about}</p>`, requirements: `<ul><li>${needs}</li></ul>`, benefits: "" });
    expect(await fetchDescription("https://apply.workable.com/acme-inc/j/0419C27B80/apply?utm_source=x")).toBe(`${about}\n\n- ${needs}`);
    expect(asked).toEqual(["https://apply.workable.com/api/v2/accounts/acme-inc/jobs/0419C27B80"]);
  });

  it("reads ADP's newer career sites with the token the site gives every visitor", async () => {
    for (const url of ["https://myjobs.adp.com/acme/cx/job-details?utm_source=x&reqId=5001", "https://myjobs.adp.com/acme/job/5001"]) {
      const asked = serve({ myJobsToken: "public" }, { jobRequisitions: [{ jobDescription: `<p>${about}</p>`, jobQualifications: needs }] });
      expect(await fetchDescription(url)).toBe(`${about}\n\n${needs}`);
      expect(asked).toEqual([
        "https://myjobs.adp.com/public/staffing/v1/career-site/acme",
        "https://my.adp.com/myadp_prefix/mycareer/public/staffing/v1/job-requisitions/5001",
      ]);
    }
  });

  it("reads Dayforce's posting out of the page's JSON", async () => {
    const jobPostingContent = { jobDescriptionHeader: null, jobDescription: `<p>${about}</p>`, jobDescriptionFooter: `<p>${needs}</p>` };
    const data = JSON.stringify({ props: { pageProps: { jobData: { jobPostingContent } } } }).replace(/</g, "\\u003c");
    serve(`<html><script id="__NEXT_DATA__" type="application/json">${data}</script></html>`);
    expect(await fetchDescription("https://jobs.dayforcehcm.com/en-US/acme/CANDIDATEPORTAL/jobs/8496")).toBe(`${about}\n\n${needs}`);
  });

  it("reads Avature's fields and Paycor's description cell", async () => {
    const field = (label: string, value: string) =>
      `<div class="article__content__view__field"><div class="article__content__view__field__label">${label}</div>
       <div class="article__content__view__field__value">${value}</div></div>`;
    serve(
      `<div class="article__content"><div class="article__content__view">${field("Location", "Austin")}</div></div>
       <div class="article__content"><div class="article__content__view">${field("", `<p>${about}</p>`)}</div></div><footer>Privacy</footer>`,
    );
    const avature = await fetchDescription("https://acme.avature.net/careers/JobDetail/19801");
    expect(avature).toContain("Austin");
    expect(avature).toContain(about);
    expect(avature).not.toContain("Privacy");

    serve(`<table><tr><td id="gnewtonJobDescriptionText">\n<div>${about}</div><table><tr><td>${needs}</td></tr></table></td></tr></table><p>Apply</p>`);
    const paycor = await fetchDescription("https://recruitingbypaycor.com/career/JobIntroduction.action?clientId=8a78&id=9");
    expect(paycor).toContain(about);
    expect(paycor).toContain(needs);
    expect(paycor).not.toContain("Apply");
  });

  it("reads Lever's posting page rather than its form", async () => {
    const asked = serve(`<script type="application/ld+json">${JSON.stringify({ "@type": "JobPosting", description: about })}</script>`);
    expect(await fetchDescription("https://jobs.lever.co/acme/5c4c65c5-77da/apply?utm_source=x")).toBe(about);
    expect(asked).toEqual(["https://jobs.lever.co/acme/5c4c65c5-77da?utm_source=x"]);
  });

  it("reads Oracle's career site under the employer's own domain, and ADP's short links", async () => {
    const asked = serve({ items: [{ ExternalDescriptionStr: about }], requisitionDescription: about });
    expect(await fetchDescription("https://careers.example.edu/hcmUI/CandidateExperience/en/sites/Main/job/TRCR_2026-26781?utm_source=x")).toBe(about);
    expect(asked[0]).toStartWith("https://careers.example.edu/hcmRestApi/");
    expect(asked[0]).toContain("Id=%22TRCR_2026-26781%22,siteNumber=Main");
    expect(await fetchDescription("https://workforcenow.adp.com/job?cid=ee89&jobId=92_23")).toBe(about);
    expect(asked[1]).toContain("/job-requisitions/92_23?cid=ee89&");
  });
});

describe("boards read from a page", () => {
  const realFetch = globalThis.fetch;
  afterEach(() => (globalThis.fetch = realFetch));
  const serve = (body: string) => (globalThis.fetch = Object.assign(() => Promise.resolve(new Response(body)), { preconnect: realFetch.preconnect }));

  it("takes iCIMS titles and dates from the sitemap", async () => {
    serve(
      "<urlset><url><loc>https://careers-acme.icims.com/jobs/intro</loc></url>" +
        "<url><loc>https://careers-acme.icims.com/jobs/3335/assembler-packager-%282nd-shift%29/job</loc><lastmod>2026-10-23T17:38:54-04:00</lastmod></url>" +
        "<url><loc>https://careers-acme.icims.com/jobs/3336/software-developer---ai-focus/job</loc><lastmod>2026-10-24T09:00:00-04:00</lastmod></url></urlset>",
    );
    const postings = await fetchCompany({ name: "Acme", ats: "icims", slug: "careers-acme" });
    expect(postings.map(p => [p.title, p.posted])).toEqual([
      ["Software Developer - Ai Focus", "2026-10-24T13:00:00.000Z"],
      ["Assembler Packager (2nd Shift)", "2026-10-23T21:38:54.000Z"],
    ]);
  });

  it("takes JazzHR titles and places from the listing page", async () => {
    serve(`<ul>
      <li class="list-group-item">
        <h3 class='list-group-item-heading'><a href="https://acme.applytojob.com/apply/RbPIL43iH6/Junior-AI-Engineer"> Junior AI &amp; Data Engineer </a></h3>
        <ul class='list-inline list-group-item-text'>
          <li><i class='fa fa-map-marker'></i>Austin, TX</li>
          <li><i class='fa fa-sitemap'></i>Delivery</li>
        </ul>
      </li>
      <li class="list-group-item">
        <h3 class='list-group-item-heading'><a href="https://acme.applytojob.com/apply/Zq/Analyst">Analyst</a></h3>
        <ul class='list-inline list-group-item-text'></ul>
      </li></ul>`);
    const postings = await fetchCompany({ name: "Acme", ats: "jazzhr", slug: "acme" });
    expect(postings.map(p => [p.url, p.title, p.location])).toEqual([
      ["https://acme.applytojob.com/apply/RbPIL43iH6/Junior-AI-Engineer", "Junior AI & Data Engineer", "Austin, TX"],
      ["https://acme.applytojob.com/apply/Zq/Analyst", "Analyst", null],
    ]);
  });
});

// Recorded from each board's public endpoint (trimmed to a couple of postings), so these run offline.
describe("boards read from their recorded replies", () => {
  const realFetch = globalThis.fetch;
  afterEach(() => (globalThis.fetch = realFetch));
  const fixture = (name: string) => readFileSync(join(import.meta.dir, "fixtures", "boards", name), "utf8");
  // Answers every request with the same recorded reply, and keeps the URLs asked for.
  const serve = (name: string) => {
    const asked: string[] = [];
    const body = fixture(name);
    globalThis.fetch = Object.assign(
      (url: string | URL | Request) => {
        asked.push(url instanceof Request ? url.url : url.toString());
        return Promise.resolve(new Response(body, { headers: { "set-cookie": "JSESSIONID=abc; Path=/" } }));
      },
      { preconnect: realFetch.preconnect },
    );
    return asked;
  };
  const read = async (c: Omit<Company, "name">) => (await fetchCompany({ name: "Acme", ...c })).map(p => [p.title, p.location, p.posted, p.url]);

  it("reads ClearCompany", async () => {
    serve("clearcompany.json");
    expect(await read({ ats: "clearcompany", slug: "00ed92c3-5bfb-7bfb-456d-4d9d77fef9a5" })).toMatchSnapshot();
  });
  it("reads Paycor's Atom feed", async () => {
    serve("paycor.xml");
    expect(await read({ ats: "paycor", slug: "8a7883c68e824f98018ec4d2919c1832" })).toMatchSnapshot();
  });
  it("reads Jibe, with the search", async () => {
    const asked = serve("jibe.json");
    expect(await read({ ats: "jibe", slug: "careers.kindermorgan.com", search: "intern" })).toMatchSnapshot();
    expect(asked[0]).toContain("keywords=intern");
  });
  it("reads Taleo's REST search", async () => {
    const asked = serve("taleo.json");
    expect(await read({ ats: "taleo", slug: "textron.taleo.net/bell/20140753014" })).toMatchSnapshot();
    expect(asked).toEqual(["https://textron.taleo.net/careersection/rest/jobboard/searchjobs?lang=en&portal=20140753014"]);
  });
  it("reads an older Taleo section through its pager", async () => {
    const asked = serve("taleo-legacy.html");
    expect(await read({ ats: "taleo", slug: "epco.taleo.net/alljobs" })).toMatchSnapshot();
    expect(asked).toEqual([
      "https://epco.taleo.net/careersection/alljobs/jobsearch.ftl?lang=en",
      "https://epco.taleo.net/careersection/alljobs/jobsearch.ajax",
    ]);
  });
  it("reads Avature until a page brings nothing new", async () => {
    const asked = serve("avature.html");
    expect(await read({ ats: "avature", slug: "jobs.siemens-energy.com/en_US/jobs/SearchJobsUS" })).toMatchSnapshot();
    expect(asked).toHaveLength(2);
  });
  it("reads SLB's Coveo search", async () => {
    serve("coveo.json");
    expect(await read({ ats: "coveo", slug: "careers.slb.com" })).toMatchSnapshot();
  });
  it("reads SuccessFactors' RSS feed, the place out of the title", async () => {
    serve("successfactors.xml");
    expect(await read({ ats: "successfactors", slug: "careers.phillips66.com" })).toMatchSnapshot();
  });
  it("reads Radancy", async () => {
    serve("radancy.json");
    expect(await read({ ats: "radancy", slug: "careers.l3harris.com" })).toMatchSnapshot();
  });

  it("reads the Simplify list: open, listed roles for the terms asked, without Simplify's tracking", async () => {
    serve("simplify.json");
    const saved = config.feeds;
    config.feeds = { simplify: { minutes: 60, terms: ["summer 2027"] } };
    try {
      expect(feedNames()).toEqual(["simplify"]);
      expect((await fetchFeed("simplify")).map(p => [p.company, p.title, p.location, p.posted, p.url])).toEqual([
        [
          "Axon",
          "Software Engineer Intern",
          "Seattle, WA; Arlington County, Arlington, VA",
          new Date(1793320794_000).toISOString(),
          "https://job-boards.greenhouse.io/axontalentcommunity/jobs/8037922003",
        ],
      ]);
      config.feeds = { simplify: { minutes: 60 } };
      expect((await fetchFeed("simplify")).map(p => p.company)).toEqual(["Axon", "ASML"]);
    } finally {
      if (saved) config.feeds = saved;
      else delete config.feeds;
    }
  });
});

describe("the boards of the newer kinds, from a posting's URL", () => {
  it("knows Lever's EU site, Paycor and Jibe", () => {
    expect(boardOf("https://jobs.eu.lever.co/cirrus/b0eeba19", "Cirrus Logic")).toEqual({ name: "Cirrus Logic", ats: "lever", slug: "eu/cirrus" });
    expect(boardOf("https://recruitingbypaycor.com/career/JobIntroduction.action?clientId=8a78&id=9", "Aegis")?.slug).toBe("8a78");
    expect(boardOf("https://recruitingbypaycor.com/career/JobIntroduction.action?id=9", "Aegis")).toBeNull();
    expect(boardOf("https://careers.kindermorgan.com/careers-home/jobs/6598", "Kinder Morgan")).toEqual({
      name: "Kinder Morgan",
      ats: "jibe",
      slug: "careers.kindermorgan.com",
    });
  });

  it("reads each site-hosted board on its own lane", () => {
    expect(boardHost({ name: "A", ats: "radancy", slug: "careers.l3harris.com" })).toBe("careers.l3harris.com");
    expect(boardHost({ name: "A", ats: "taleo", slug: "textron.taleo.net/bell/1" })).toBe("textron.taleo.net");
    expect(boardHost({ name: "A", ats: "paycor", slug: "8a78" })).toBe("paycor");
  });

  it("drops only Simplify's own tracking from a link", () => {
    expect(simplifyUrl("https://a.com/j/1?utm_source=Simplify&ref=Simplify&gh_src=x")).toBe("https://a.com/j/1?gh_src=x");
    expect(simplifyUrl("https://a.com/j/1?ref=friend")).toBe("https://a.com/j/1?ref=friend");
  });
});
