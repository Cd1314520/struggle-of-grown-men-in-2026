import { afterEach, describe, expect, it, spyOn } from "bun:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fetchBoard, probeEmployer } from "../src/boards";
import { config } from "../src/config";
import { kvGet, kvSet, type Job } from "../src/db";

describe("reading LinkedIn", () => {
  it("turns a query's next page even when its first page was all taken by an earlier query", async () => {
    const data = mkdtempSync(join(tmpdir(), "auto-apply-boards-"));
    try {
      const proc = Bun.spawn([process.execPath, join(import.meta.dir, "fixtures", "linkedin-pages.ts")], {
        cwd: resolve(import.meta.dir, ".."),
        env: { ...process.env, AUTO_APPLY_DATA: data },
        stdout: "pipe",
        stderr: "pipe",
      });
      const out = new Response(proc.stdout).text();
      const err = new Response(proc.stderr).text();
      assert.equal(await proc.exited, 0, `${await out}\n${await err}`);
    } finally {
      rmSync(data, { recursive: true, force: true });
    }
  });
});

describe("a job board that blocks part way", () => {
  const real = { fetch: globalThis.fetch, boards: config.boards };
  afterEach(() => {
    globalThis.fetch = real.fetch;
    if (real.boards) config.boards = real.boards;
    else delete config.boards;
    kvSet("board.linkedin.blockedUntil", "1970-01-01T00:00:00.000Z");
  });
  // LinkedIn shows a posting for the first query and refuses the second.
  const read = (refused: string) => {
    config.boards = { location: "Houston, TX", distance: 25, queries: ["first", "second"], linkedin: { minutes: 60, pages: 1 } };
    globalThis.fetch = Object.assign(
      (input: string | URL | Request) => {
        const query = new URL(input instanceof Request ? input.url : input).searchParams.get("keywords");
        const card =
          '<li><div data-entity-urn="urn:li:jobPosting:77"><h3 class="base-search-card__title">Intern</h3><h4 class="base-search-card__subtitle">Fiction Board</h4></div></li>';
        return Promise.resolve(query === refused ? new Response("", { status: 429 }) : new Response(card));
      },
      { preconnect: real.fetch.preconnect },
    );
    // The pause between requests is several seconds; run it at once.
    const wait = spyOn(globalThis, "setTimeout").mockImplementation(((fn: () => void) => (fn(), 0)) as unknown as typeof setTimeout);
    return fetchBoard("linkedin").finally(() => {
      wait.mockRestore();
    });
  };

  it("keeps what it read before the block, and still leaves the board alone for a while", async () => {
    kvSet("last.board.linkedin.ok", "2026-01-01T00:00:00.000Z");
    expect((await read("second")).map(p => p.url)).toEqual(["https://www.linkedin.com/jobs/view/77"]);
    expect(Date.parse(kvGet("board.linkedin.blockedUntil") ?? "")).toBeGreaterThan(Date.now());
    // The next read goes back as far as this one: it did not see everything.
    expect(kvGet("last.board.linkedin.ok")).toBe("2026-01-01T00:00:00.000Z");
  });

  it("fails when it read nothing", async () => {
    await assert.rejects(read("first"), /search answered 429/);
  });
});

describe("looking for a posting on the board an employer's name suggests", () => {
  const real = globalThis.fetch;
  afterEach(() => {
    globalThis.fetch = real;
  });
  const body = (about: string) => Array.from({ length: 80 }, (_, i) => `${about} duty ${i} for the intern`).join(". ");
  // One greenhouse board, for `slug`, with these postings; LinkedIn shows `linkedin` for the job.
  const web = (slug: string, jobs: { id: number; location: string; content?: string }[], linkedin?: string) => {
    globalThis.fetch = Object.assign(
      (input: string | URL | Request) => {
        const url = input instanceof Request ? input.url : input.toString();
        if (url.startsWith(`https://boards-api.greenhouse.io/v1/boards/${slug}/jobs`))
          return Promise.resolve(
            Response.json({
              jobs: jobs.map(j => ({
                absolute_url: `https://boards.greenhouse.io/${slug}/jobs/${j.id}`,
                title: "Hardware Engineering Intern",
                location: { name: j.location },
                content: j.content ?? "",
              })),
            }),
          );
        if (linkedin && url.includes("linkedin.com/jobs-guest"))
          return Promise.resolve(new Response(`<div class="show-more-less-html__markup">${linkedin}</div>`));
        return Promise.resolve(new Response("{}", { status: 404 }));
      },
      { preconnect: real.preconnect },
    );
  };
  const job = (company: string, fields: Partial<Job> = {}) =>
    ({
      id: 1,
      company,
      title: "Hardware Engineering Intern",
      location: "Houston, TX",
      url: "https://www.linkedin.com/jobs/view/4000000001",
      description: null,
      ...fields,
    }) as Job;
  const found = async (j: Job) => (await probeEmployer(j))?.posting.url.split("/").at(-1) ?? null;

  it("does not take a same-titled posting elsewhere, which may be another company's", async () => {
    web("fictionone", [
      { id: 1, location: "Boston, MA" },
      { id: 2, location: "Remote - United States" },
    ]);
    expect(await found(job("Fiction One"))).toBeNull();
    // Two places that share only a common word are not one place.
    expect(await found(job("Fiction One", { location: "United States" }))).toBeNull();
  });

  it("takes the one in the job's city, unless its text is another posting's", async () => {
    web("fictiontwo", [
      { id: 1, location: "Boston, MA" },
      { id: 2, location: "Houston, Texas", content: body("circuit") },
    ]);
    expect(await found(job("Fiction Two"))).toBe("2");
    expect(await found(job("Fiction Two", { description: body("payroll") }))).toBeNull();
  });

  it("takes the one whose text is the job's, wherever it says it is", async () => {
    web(
      "fictionthree",
      [
        { id: 1, location: "Houston, TX", content: body("payroll") },
        { id: 2, location: "Remote", content: body("circuit") },
      ],
      body("circuit"),
    );
    expect(await found(job("Fiction Three", { description: body("circuit") }))).toBe("2");
    // With no text of its own, the job's is read from LinkedIn.
    expect(await found(job("Fiction Three"))).toBe("2");
  });

  it("does not move a job to an office abroad that shares its text", async () => {
    const description = body("circuit");
    const offices = (...locations: string[]) => locations.map((location, i) => ({ id: i + 1, location, content: description }));
    const at = (location: string) => found(job("Fiction Four", { description, location }));

    web("fictionfour", offices("London", "Boston, MA", "San Francisco, CA"));
    expect(await at("San Francisco Bay Area")).toBe("3");
    // No office is in the job's city: one in the US, whatever the board lists first.
    expect(await at("United States")).toBe("2");
    expect(await at("London, United Kingdom")).toBe("1");

    web("fictionfour", offices("Remote", "Boston, MA"));
    expect(await at("Houston, TX")).toBe("2");

    // Only offices abroad are left, one of them in a city of the same name.
    web("fictionfour", offices("London, United Kingdom", "Toronto, Canada"));
    expect(await at("San Francisco Bay Area")).toBeNull();
    expect(await at("London, OH")).toBeNull();
  });
});
