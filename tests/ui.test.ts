import { describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { serveUi } from "../src/ui";

describe("the web UI", () => {
  it("loads a route with malformed percent escapes and still decodes valid parts", () => {
    const child = Bun.spawnSync(
      [
        process.execPath,
        "--eval",
        `
        import assert from "node:assert/strict";
        globalThis.location = { hash: "#profile/bad%ZZ/valid%20part" };
        const { route } = await import(${JSON.stringify(join(import.meta.dir, "../ui/lib/router.ts"))});
        assert.equal(route().page, "profile");
        assert.deepEqual(route().parts, ["bad%ZZ", "valid part"]);
        `,
      ],
      { stdout: "pipe", stderr: "pipe" },
    );
    if (child.exitCode !== 0) throw new Error(child.stderr.toString());
  });

  it("serves the page, which loads the bundle and the stylesheet", async () => {
    const page = await serveUi("/");
    expect(page?.headers.get("content-type")).toStartWith("text/html");
    const html = (await page?.text()) ?? "";
    expect(html).toContain('<script type="module" src="/assets/app.js">');
    expect(html).toContain('href="/assets/app.css"');
  });

  it("bundles the app and its Tailwind stylesheet from a foreign working directory", () => {
    const cwd = mkdtempSync(join(tmpdir(), "auto-apply-ui-"));
    const foreignProperty = "--foreign-cwd-regression";
    try {
      writeFileSync(join(cwd, "index.html"), `<div class="[${foreignProperty}:1]"></div>`);
      const child = Bun.spawnSync(
        [
          process.execPath,
          "--eval",
          String.raw`
import assert from "node:assert/strict";
import { serveUi } from ${JSON.stringify(join(import.meta.dir, "../src/ui.ts"))};

const res = await serveUi("/assets/app.js");
assert.equal(res?.status, 200);
assert.ok(res.headers.get("content-type")?.startsWith("text/javascript"));
const js = await res.text();
assert.ok(js.includes("/api/stream"), "the app bundle should connect to the API stream");
assert.ok(!/^\s*import\s/m.test(js), "the app bundle should not need separate scripts");

const css = await serveUi("/assets/app.css");
assert.equal(css?.status, 200);
assert.ok(css.headers.get("content-type")?.startsWith("text/css"));
const styles = await css.text();
assert.ok(styles.includes("--color-accent"), "the stylesheet should include the UI theme");
assert.ok(/\.sr-only\s*\{/.test(styles), "Tailwind should generate utilities used by the UI");
assert.ok(!styles.includes(${JSON.stringify(foreignProperty)}), "Tailwind should not generate utilities from the working directory");
assert.equal(await serveUi("/assets/nothing.js"), null);
`,
        ],
        {
          cwd,
          env: { ...process.env, NODE_ENV: "test", AUTO_APPLY_UI: join(import.meta.dir, "../ui") },
          stderr: "pipe",
        },
      );
      if (child.exitCode !== 0) throw new Error(`UI build scenario failed (${child.exitCode}):\n${child.stderr.toString()}`);
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  }, 30_000);

  it("routes the Early outreach page and names it in the nav", async () => {
    const js = (await (await serveUi("/assets/app.js"))?.text()) ?? "";
    expect(js).toContain("/api/outreach");
    expect(js).toContain("Early outreach");
  }, 30_000);

  it("serves the fonts it ships with", async () => {
    const font = await serveUi("/assets/fonts/inter.woff2");
    expect(font?.headers.get("content-type")).toBe("font/woff2");
    expect((await font?.arrayBuffer())?.byteLength).toBeGreaterThan(10_000);
  });

  it("leaves non-asset paths to the API", async () => {
    expect(await serveUi("/api/state")).toBeNull();
    expect(await serveUi("/app.tsx")).toBeNull();
  });
});
