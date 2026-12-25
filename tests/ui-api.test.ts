import { afterEach, describe, expect, it, mock } from "bun:test";
import { rejects } from "node:assert/strict";

const errors: string[] = [];
void mock.module("sonner", () => ({ toast: { error: (m: string) => errors.push(m), success: () => {} } }));
const { api, queryClient, refreshAll } = await import("../ui/lib/api");
const realFetch = globalThis.fetch;

describe("the page's requests", () => {
  afterEach(() => {
    globalThis.fetch = realFetch;
    errors.length = 0;
  });

  it("does not promise nothing changed when an approval loses its answer on the way back", async () => {
    globalThis.fetch = (() => Promise.reject(new TypeError("Failed to fetch"))) as unknown as typeof fetch;
    expect(
      await api.jobAction(1, { action: "approve" }).then(
        () => "ok",
        () => "failed",
      ),
    ).toBe("failed");
    expect(errors.length).toBe(1);
    expect(errors[0]).not.toContain("Nothing was changed");
    expect(errors[0]).toContain("Reload");
  });

  it("invalidates cached profile files only after a successful resume import accept", async () => {
    const key = ["profile", "answers.md"];
    queryClient.setQueryData(key, "Fictional old notes");
    try {
      globalThis.fetch = (() => Promise.resolve(new Response('{"error":"not ready"}', { status: 409 }))) as unknown as typeof fetch;
      await rejects(api.acceptImport(true));
      expect(queryClient.getQueryState(key)?.isInvalidated).toBe(false);
      globalThis.fetch = (() => Promise.resolve(Response.json({ ok: true }))) as unknown as typeof fetch;
      await api.acceptImport(true);
      expect(queryClient.getQueryState(key)?.isInvalidated).toBe(true);
    } finally {
      queryClient.removeQueries({ queryKey: key });
    }
  });

  it("reads the profile files again with everything else, and says what a saved one was edited from", async () => {
    const key = ["profile", "answers.md"];
    queryClient.setQueryData(key, "Fictional old notes");
    try {
      await refreshAll();
      expect(queryClient.getQueryState(key)?.isInvalidated).toBe(true);
      let sent: unknown = null;
      globalThis.fetch = ((_url: string, init: { body: string }) => {
        sent = JSON.parse(init.body);
        return Promise.resolve(Response.json({ ok: true }));
      }) as unknown as typeof fetch;
      await api.saveProfile("answers.md", "new", "old");
      expect(sent).toEqual({ text: "new", base: "old" });
    } finally {
      queryClient.removeQueries({ queryKey: key });
    }
  });

  it("says to reload when the answer's body is lost after its headers came", async () => {
    globalThis.fetch = (() =>
      Promise.resolve({
        ok: true,
        status: 200,
        headers: new Headers({ "content-type": "application/json" }),
        json: () => Promise.reject(new TypeError("network error")),
        text: () => Promise.reject(new TypeError("network error")),
      })) as unknown as typeof fetch;
    expect(
      await api.jobAction(1, { action: "approve" }).then(
        () => "ok",
        () => "failed",
      ),
    ).toBe("failed");
    expect(errors.length).toBe(1);
    expect(errors[0]).toContain("Reload");
  });
});
