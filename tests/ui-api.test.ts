import { afterEach, describe, expect, it, mock } from "bun:test";

const errors: string[] = [];
void mock.module("sonner", () => ({ toast: { error: (m: string) => errors.push(m), success: () => {} } }));
const { api } = await import("../ui/lib/api");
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
