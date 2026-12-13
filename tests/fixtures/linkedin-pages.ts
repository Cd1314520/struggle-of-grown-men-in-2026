// Two LinkedIn queries whose first pages overlap: the second query's first page holds only postings the
// first query already took, and its second page holds postings no other query found. The read must
// still turn that second page.
import assert from "node:assert/strict";

assert(process.env["AUTO_APPLY_DATA"], "isolated data dir required");

// The pause between requests is several seconds; run it at once.
globalThis.setTimeout = ((fn: () => void) => (fn(), 0)) as unknown as typeof setTimeout;

const card = (id: number) =>
  `<li><div data-entity-urn="urn:li:jobPosting:${id}"><h3 class="base-search-card__title">Engineer ${id}</h3><h4 class="base-search-card__subtitle">Co ${id}</h4><span class="job-search-card__location">Austin, TX</span></div></li>`;
const page = (ids: number[]) => ids.map(card).join("");
const range = (from: number) => Array.from({ length: 10 }, (_, i) => from + i);
// query → start → the postings on that page
const pages: Record<string, Record<string, number[]>> = {
  first: { "0": range(1), "10": range(11) },
  second: { "0": range(1), "10": range(101) },
};
const asked: string[] = [];
globalThis.fetch = ((input: string) => {
  const params = new URL(input).searchParams;
  const q = params.get("keywords") ?? "";
  const start = params.get("start") ?? "0";
  asked.push(`${q}@${start}`);
  return Promise.resolve(new Response(page(pages[q]?.[start] ?? []), { status: 200 }));
}) as unknown as typeof fetch;

const { config } = await import("../../src/config");
config.boards = { location: "Houston, TX", distance: 25, queries: ["first", "second"], linkedin: { minutes: 60, pages: 2 } };
const { fetchBoard } = await import("../../src/boards");

const postings = await fetchBoard("linkedin");
const urls = new Set(postings.map(p => p.url));
assert.deepEqual(asked, ["first@0", "first@10", "second@0", "second@10"], "every query reads its own pages");
for (const id of [...range(1), ...range(11), ...range(101)]) assert(urls.has(`https://www.linkedin.com/jobs/view/${id}`), `missing ${id}`);
assert.equal(postings.length, 30, "no posting twice");
