import { describe, expect, it } from "bun:test";
import { join } from "node:path";
import type { QuestionGroup } from "../src/questions";
import { shownIndex } from "../ui/pages/questions/model";

const group = (key: string) => ({ key }) as QuestionGroup;

describe("the question on screen", () => {
  const [a, b, c] = [group("a"), group("b"), group("c")];
  it("stays when a live update puts a newer one above it and the URL names none", () => {
    expect(shownIndex([a, b], null, { key: null, index: 0 })).toBe(0);
    expect(shownIndex([c, a, b], null, { key: "a", index: 0 })).toBe(1);
  });
  it("is the one in the URL when that is still open", () => {
    expect(shownIndex([a, b, c], "c", { key: "a", index: 0 })).toBe(2);
    expect(shownIndex([a, b], "gone", { key: "b", index: 1 })).toBe(1);
  });
  it("gives way to the one in its place once it closes", () => {
    expect(shownIndex([a, c], "b", { key: "b", index: 1 })).toBe(1);
    expect(shownIndex([a], "b", { key: "b", index: 1 })).toBe(0);
    expect(shownIndex([], null, { key: "b", index: 1 })).toBe(0);
  });
});

// Rendered to a string, with the key bindings the page registers caught on the way: there is no DOM here.
// Its own process, since the module mocks would leak into other tests.
describe("the keys on an open job", () => {
  it("do nothing on the next job until it has settled after the one just decided", () => {
    const ui = (path: string) => JSON.stringify(join(import.meta.dir, "../ui", path));
    const script = `
import assert from "node:assert/strict";
import { mock } from "bun:test";
globalThis.location = { hash: "#review/1" };
globalThis.addEventListener ??= () => {};
const calls = [];
let bindings = [];
const job = id => ({
  id, title: "Intern", company: "Acme", url: "https://ats.example/" + id, status: "awaiting_approval", updated_at: "2026-01-01T00:00:00Z",
  gate: null, events: [], history: [], steps: [], sources: [], score: 80, submissionAmbiguous: false,
});
const real = await import(${ui("lib/api.ts")});
await mock.module(${ui("lib/api.ts")}, () => ({
  ...real,
  useJob: id => ({ data: job(id) }),
  useSummary: () => ({ data: undefined }),
  refreshAll: async () => {},
  api: { ...real.api, jobAction: async (id, body) => { calls.push([id, body.action]); } },
}));
const hotkeys = await import(${ui("lib/hotkeys.ts")});
await mock.module(${ui("lib/hotkeys.ts")}, () => ({ ...hotkeys, useHotkeys: list => { bindings.push(...list.filter(Boolean)); } }));
for (const part of ["overview", "fit", "resume", "posting", "activity", "interview"]) {
  const names = { overview: "Overview", fit: "Fit", resume: "Resume", posting: "Posting", activity: "Activity", interview: "InterviewPrep" };
  await mock.module(${JSON.stringify(join(import.meta.dir, "../ui/pages/job"))} + "/" + part + ".tsx", () => ({ [names[part]]: () => null }));
}
const { createElement } = await import("react");
const { renderToString } = await import("react-dom/server");
const { QueryClientProvider } = await import("@tanstack/react-query");
const { JobDetail } = await import(${ui("pages/job/detail.tsx")});
const show = id => { bindings = []; renderToString(createElement(QueryClientProvider, { client: real.queryClient }, createElement(JobDetail, { id, layout: "page" }))); };
const press = async key => { for (const b of bindings) if (b.key === key) b.run({}); await Bun.sleep(5); };

show(1);
await press("a");
assert.deepEqual(calls, [[1, "approve"]]);
show(2);
await press("a");
await press("x");
assert.deepEqual(calls, [[1, "approve"]], "a second press must not decide the next job");
await Bun.sleep(1600);
show(2);
await press("a");
assert.deepEqual(calls, [[1, "approve"], [2, "approve"]], "once settled, the key works");
process.exit(0);
`;
    const child = Bun.spawnSync([process.execPath, "--eval", script], { cwd: join(import.meta.dir, ".."), stdout: "pipe", stderr: "pipe" });
    if (child.exitCode !== 0) throw new Error(child.stderr.toString() + child.stdout.toString());
  }, 30_000);
});
