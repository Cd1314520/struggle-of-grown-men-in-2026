import { afterAll, describe, expect, it } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { agyCatalog, denyRules, foreignServer, parseAgyModels, parseAgyPluginServers, parseAgyServers, runAntigravity, stepOfTool } from "../src/antigravity";
import { lastEventId, recentEvents, workerEvents } from "../src/db";
import { isCapacityError } from "../src/errors";
import { harnessOf, S, schema, usesPlaywright, type HostTool, type WorkerOptions } from "../src/worker";

const dir = mkdtempSync(join(tmpdir(), "auto-apply-agy-"));
const argsFile = join(dir, "args.json");
process.env["AUTO_APPLY_AGY"] = join(import.meta.dir, "fixtures", "fake-agy.ts");
process.env["FAKE_AGY_ARGS"] = argsFile;
afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

const tool = (handler: HostTool["handler"]): HostTool => ({ description: "Report.", parameters: schema({ note: S.str("A note") }), handler });
const run = (plan: object, opts: Partial<WorkerOptions> = {}) =>
  runAntigravity({
    name: "agy-test",
    model: "antigravity/gemini-3.8-flash-medium",
    cwd: dir,
    builtins: ["read"],
    prompt: `Do the task.\n${JSON.stringify(plan)}`,
    tools: {},
    ...opts,
  });
interface Given {
  argv: string[];
  cwd: string;
  event: string;
  prompt: string;
  mcp: { mcpServers: Record<string, Record<string, unknown>> } | null;
}
const given = () => JSON.parse(readFileSync(argsFile, "utf8")) as Given;
const flag = (args: string[], name: string) => args[args.indexOf(name) + 1];
// The errors the worker logged since the event `after`.
const errorsSince = (after: number) =>
  recentEvents(50, null, ["error"])
    .filter(e => e.id > after && e.worker === "agy-test")
    .map(e => e.message);
const report = { report_result: tool(() => "ok") };
const mcpDenied = () => {
  const { permissions } = JSON.parse(flag(given().argv, "--settings") ?? "{}") as { permissions: { deny: string[] } };
  return permissions.deny.filter(r => r.startsWith("mcp("));
};

describe("choosing the agy harness", () => {
  it("runs antigravity models on agy, with Playwright for the browser", () => {
    expect(harnessOf("antigravity/gemini-3.8-flash-medium")).toBe("antigravity");
    expect(harnessOf("google/gemini-3.8-flash")).toBe("omp");
    expect(usesPlaywright("antigravity/gemini-4-argon-high")).toBe(true);
  });
});

describe("an agy worker", () => {
  it("serves its host tools over MCP, behind a token, and reads the events to the end", async () => {
    let got: unknown = null;
    const result = await run(
      { tool: "report_result", args: { note: "hello" } },
      {
        tools: {
          report_result: tool(args => {
            got = args;
            return "RECORDED";
          }),
        },
      },
    ).done;
    expect(result.status).toBe("completed");
    expect(got).toEqual({ note: "hello" });
    expect(JSON.parse(result.lastText)).toEqual({ unauthorized: 401, tools: ["report_result"], reply: "RECORDED" });
  });

  it("runs headless on the stage's model, the prompt on stdin with the system prompt first", async () => {
    await run({ tool: "report_result", args: {} }, { tools: report }).done;
    const { argv, cwd, event, prompt, mcp } = given();
    expect(argv).not.toContain("-p");
    expect(flag(argv, "--input-format")).toBe("stream-json");
    expect(flag(argv, "--output-format")).toBe("stream-json");
    expect(argv).toContain("--dangerously-skip-permissions");
    expect(flag(argv, "--model")).toBe("gemini-3.8-flash-medium");
    expect(argv.join(" ")).not.toContain("Do the task");
    expect(cwd.toLowerCase()).toBe(dir.toLowerCase());
    expect(event).toBe("user");
    expect(prompt.startsWith("You are a worker")).toBe(true);
    expect(prompt).toContain('"host" MCP server');
    const host = mcp?.mcpServers["host"] ?? {};
    expect(host["timeoutSeconds"]).toBe(172800);
    expect(host["tools"]).toEqual({ report_result: { eager: true } });
    expect(mcp?.mcpServers["application_browser"]).toBeUndefined();
  });

  it("denies commands to every worker without bash, and writing files to one given no file-writing tool", async () => {
    expect(denyRules([])).toEqual(["write_file(*)", "command(*)"]);
    expect(denyRules(["read", "web_search"])).toEqual(["write_file(*)", "command(*)"]);
    expect(denyRules(["read", "bash"])).toEqual(["write_file(*)"]);
    // What fill, track, questionnaire, prep, locate and discover are given: they write files, but run nothing,
    // and cannot write the agy hooks or MCP servers that would run something for them.
    const writer = ["write_file(.agents/)", `write_file(${join(homedir(), ".gemini").replaceAll("\\", "/")}/)`, "command(*)"];
    expect(denyRules(["read", "write"])).toEqual(writer);
    expect(denyRules(["read", "write", "edit"])).toEqual(writer);
    expect(denyRules(["read", "write", "web_search"])).toEqual(writer);
    expect(denyRules(["read", "write", "edit", "bash"])).toEqual([]);
    await run({ tool: "report_result", args: {} }, { tools: report, builtins: [] }).done;
    const settings = JSON.parse(flag(given().argv, "--settings") ?? "{}") as { permissions?: { deny?: string[] } };
    expect(settings.permissions?.deny).toEqual(["write_file(*)", "command(*)"]);
    await run({ tool: "report_result", args: {} }, { tools: report, builtins: ["read", "write"] }).done;
    expect(JSON.parse(flag(given().argv, "--settings") ?? "{}")).toEqual({ permissions: { deny: writer } });
    await run({ tool: "report_result", args: {} }, { tools: report, builtins: ["read", "write", "edit", "bash"] }).done;
    expect(given().argv).not.toContain("--settings");
  });

  it("takes the MCP config out of the working directory afterwards, leaving one that was there", async () => {
    const own = mkdtempSync(join(dir, "own-"));
    await run({ tool: "report_result", args: {} }, { tools: report, cwd: own }).done;
    expect(existsSync(join(own, ".agents", "mcp_config.json"))).toBe(false);
    mkdirSync(join(own, ".agents"), { recursive: true });
    writeFileSync(join(own, ".agents", "mcp_config.json"), '{"mcpServers":{}}');
    await run({ tool: "report_result", args: {} }, { tools: report, cwd: own }).done;
    expect(readFileSync(join(own, ".agents", "mcp_config.json"), "utf8")).toBe('{"mcpServers":{}}');
  });

  it("keeps the config that was there on disk during the run, and puts back one a killed run left behind", async () => {
    const own = mkdtempSync(join(dir, "killed-"));
    const file = join(own, ".agents", "mcp_config.json");
    mkdirSync(join(own, ".agents"));
    writeFileSync(file, '{"mcpServers":{"mine":{}}}');
    let during = null as string | null;
    const peek = { report_result: tool(() => ((during = readFileSync(`${file}.auto-apply.bak`, "utf8")), "ok")) };
    await run({ tool: "report_result", args: {} }, { tools: peek, cwd: own }).done;
    expect(during).toBe('{"mcpServers":{"mine":{}}}');
    expect(readFileSync(file, "utf8")).toBe('{"mcpServers":{"mine":{}}}');
    expect(existsSync(`${file}.auto-apply.bak`)).toBe(false);

    // What a run killed mid-way leaves: its own config in place, the owner's in the backup.
    writeFileSync(`${file}.auto-apply.bak`, '{"mcpServers":{"mine":{}}}');
    writeFileSync(file, '{"mcpServers":{"host":{"serverUrl":"http://127.0.0.1:1/mcp"}}}');
    await run({ tool: "report_result", args: {} }, { tools: report, cwd: own }).done;
    expect(readFileSync(file, "utf8")).toBe('{"mcpServers":{"mine":{}}}');
    expect(existsSync(`${file}.auto-apply.bak`)).toBe(false);

    // Killed where there was no config before: the empty backup says so, and nothing is left.
    const none = mkdtempSync(join(dir, "killed-none-"));
    const left = join(none, ".agents", "mcp_config.json");
    mkdirSync(join(none, ".agents"));
    writeFileSync(`${left}.auto-apply.bak`, "");
    writeFileSync(left, '{"mcpServers":{"host":{"serverUrl":"http://127.0.0.1:1/mcp"}}}');
    await run({ tool: "report_result", args: {} }, { tools: report, cwd: none }).done;
    expect(existsSync(left)).toBe(false);
    expect(existsSync(`${left}.auto-apply.bak`)).toBe(false);
  });

  it("never restores a backup the owner made by hand", async () => {
    const own = mkdtempSync(join(dir, "by-hand-"));
    const file = join(own, ".agents", "mcp_config.json");
    mkdirSync(join(own, ".agents"));
    writeFileSync(file, '{"mcpServers":{"now":{}}}');
    writeFileSync(`${file}.bak`, '{"mcpServers":{"old":{}}}');
    await run({ tool: "report_result", args: {} }, { tools: report, cwd: own }).done;
    expect(readFileSync(file, "utf8")).toBe('{"mcpServers":{"now":{}}}');
    expect(readFileSync(`${file}.bak`, "utf8")).toBe('{"mcpServers":{"old":{}}}');
  });

  it("starts workers that share a directory one after the other", async () => {
    const shared = mkdtempSync(join(dir, "shared-"));
    const order: string[] = [];
    const slow = run(
      { tool: "wait", args: {} },
      {
        cwd: shared,
        tools: {
          wait: tool(async () => {
            order.push("first started");
            await Bun.sleep(500);
            order.push("first done");
            return "ok";
          }),
        },
      },
    );
    const next = run({ tool: "report_result", args: {} }, { cwd: shared, tools: { report_result: tool(() => (order.push("second started"), "ok")) } });
    expect((await slow.done).status).toBe("completed");
    expect((await next.done).status).toBe("completed");
    expect(order).toEqual(["first started", "first done", "second started"]);
  });

  it("attaches Playwright to the application's proxy for a browser worker, without the tools that would lose its tab", async () => {
    await run({ tool: "report_result", args: {} }, { tools: report, browser: true, cdpPort: 45678, builtins: [] }).done;
    const browser = given().mcp?.mcpServers["application_browser"] ?? {};
    const args = browser["args"] as string[];
    expect(flag(args, "--cdp-endpoint")).toBe("http://127.0.0.1:45678");
    expect(args).toContain("--no-webmcp");
    expect(browser["disabledTools"]).toContain("browser_close");
    expect(browser["disabledTools"]).toContain("browser_fill_form");
    expect(given().prompt).toContain("Never use agy's own browser");
  });

  it("keeps a browser worker off the MCP servers of the user's own config, such as browser and playwright", async () => {
    const after = lastEventId();
    const calls = [
      { server: "application_browser", tool: "browser_click" },
      { server: "browser", tool: "browser_click" },
      { server: "playwright", tool: "browser_navigate" },
    ];
    const env = { FAKE_AGY_SERVERS: "browser,browser_x,playwright,my server" };
    await run({ tool: "report_result", args: {}, calls }, { tools: report, browser: true, builtins: ["read", "write"], env }).done;
    const { mcp, prompt } = given();
    expect(Object.keys(mcp?.mcpServers ?? {})).toEqual(["host", "application_browser"]);
    expect(mcpDenied()).toEqual(["mcp(browser/*)", "mcp(browser_x/*)", "mcp(playwright/*)", "mcp(my server/*)"]);
    expect(prompt).toContain('on the "application_browser" MCP server. Only these two servers belong to this task');
    const called = errorsSince(after).map(e => /not the app's \((\w+)\)/.exec(e)?.[1]);
    expect(called.sort()).toEqual(["browser", "playwright"]);
  });

  it("never denies the app's own servers, and says when the user's config takes one of their names", async () => {
    expect(denyRules(["read", "write", "bash"], ["host", "application_browser", "playwright"])).toEqual(["mcp(playwright/*)"]);
    const after = lastEventId();
    await run({ tool: "report_result", args: {} }, { tools: report, env: { FAKE_AGY_SERVERS: "application_browser" } }).done;
    expect(errorsSince(after).some(e => e.includes('named "application_browser"'))).toBe(true);
  });

  it("still runs, and says so, when the user's servers cannot be listed", async () => {
    const after = lastEventId();
    const result = await run({ tool: "report_result", args: {} }, { tools: report, env: { FAKE_AGY_SERVERS: "broken" } }).done;
    expect(result.status).toBe("completed");
    expect(errorsSince(after).some(e => e.includes("invalid mcp_config.json"))).toBe(true);
  });

  it("denies the MCP servers of installed plugins too, and either list when the other cannot be read", async () => {
    const plugins = JSON.stringify([
      { name: "no-servers", enabled: true, path: "x" },
      { name: "web-kit", enabled: true, path: "x", mcpServers: ["browser", "devtools"] },
    ]);
    const start = (env: Record<string, string>) => run({ tool: "report_result", args: {} }, { tools: report, env }).done;
    await start({ FAKE_AGY_SERVERS: "playwright", FAKE_AGY_PLUGINS: plugins });
    expect(mcpDenied()).toEqual(["mcp(playwright/*)", "mcp(web-kit_browser/*)", "mcp(web-kit_devtools/*)"]);
    await start({ FAKE_AGY_SERVERS: "broken", FAKE_AGY_PLUGINS: plugins });
    expect(mcpDenied()).toEqual(["mcp(web-kit_browser/*)", "mcp(web-kit_devtools/*)"]);
    const after = lastEventId();
    await start({ FAKE_AGY_SERVERS: "playwright", FAKE_AGY_PLUGINS: "not json" });
    expect(mcpDenied()).toEqual(["mcp(playwright/*)"]);
    expect(errorsSince(after).some(e => e.includes("the MCP servers of agy's plugins"))).toBe(true);
    expect(parseAgyPluginServers("[]\n")).toEqual([]);
  });

  it("reads the names in agy's server list", () => {
    const table = "NAME           TYPE   STATUS    COMMAND/URL\noff            stdio  disabled  node\nzz with space  http   enabled   https://x.test/mcp\n";
    expect(parseAgyServers(table)).toEqual(["off", "zz with space"]);
    expect(parseAgyServers("No MCP servers configured.\n")).toEqual([]);
    expect(() => parseAgyServers("something else")).toThrow("unexpected output");
  });

  it("tells the app's MCP servers from others", () => {
    expect(foreignServer("call_mcp_tool", { ServerName: "host" })).toBeNull();
    expect(foreignServer("call_mcp_tool", { ServerName: "application_browser" })).toBeNull();
    expect(foreignServer("call_mcp_tool", { ServerName: "browser" })).toBe("browser");
    expect(foreignServer("mcp_host_report_result")).toBeNull();
    expect(foreignServer("mcp_browser_browser_click")).toBe("mcp_browser_browser_click");
    expect(foreignServer("run_command")).toBeNull();
  });

  it("logs what its commands and browser tools act on, never what they type or what host tools get", async () => {
    const after = lastEventId();
    await run({ tool: "report_result", args: {} }, { tools: report }).done;
    const steps = workerEvents("agy-test", after, 20)
      .filter(e => e.kind === "step")
      .map(e => e.message);
    expect(steps.sort()).toEqual(["browser type: First name", "shell: Get-Content notes.txt"]);
    expect(steps.join(" ")).not.toContain("Ada");
  });

  it("names the steps of eager MCP tools by their server", () => {
    expect(stepOfTool("mcp_application_browser_browser_click", { element: "Submit" })).toBe("browser click: Submit");
    expect(stepOfTool("mcp_host_ask_user", { question: "?" })).toBeNull();
    expect(stepOfTool("call_mcp_tool", { ServerName: "application_browser", ToolName: "browser_navigate", Arguments: { url: "https://x.test" } })).toBe(
      "browser navigate: https://x.test",
    );
  });

  it("stops when aborted while a host tool is still waiting", async () => {
    const handle = run({ tool: "wait", args: {} }, { tools: { wait: tool(() => new Promise<string>(resolve => setTimeout(resolve, 60_000, "late"))) } });
    await Bun.sleep(1500);
    handle.abort();
    expect((await handle.done).status).toBe("aborted");
  });

  it("stops at its time allowance", async () => {
    const result = await run({ hang: true }, { maxTime: "1s" }).done;
    expect(result.status).toBe("error");
    expect(result.error).toContain("time allowance of 1s");
  });

  it("says when agy is not signed in", async () => {
    const result = await run({ signedOut: true }).done;
    expect(result.status).toBe("error");
    expect(result.error).toContain("not signed in");
    expect(isCapacityError(result.error)).toBe(true);
  });

  it("fails only that worker, as capacity, when agy dies before reading a long prompt", async () => {
    const seen: unknown[] = [];
    const note = (e: unknown) => seen.push(e);
    process.on("unhandledRejection", note);
    process.env["FAKE_AGY_DIES"] = "1";
    try {
      const results = await Promise.all(
        [1, 2, 3].map(
          () =>
            run({}, { cwd: mkdtempSync(join(dir, "dies-")), tools: report, prompt: `${"x".repeat(2 * 1024 * 1024)}\n{}`, env: { FAKE_AGY_DIES: "1" } }).done,
        ),
      );
      for (const result of results) {
        expect(result.status).toBe("error");
        expect(result.error).toContain("authentication failed or timed out");
        expect(isCapacityError(result.error)).toBe(true);
      }
      await Bun.sleep(300);
      expect(seen).toEqual([]);
    } finally {
      delete process.env["FAKE_AGY_DIES"];
      process.off("unhandledRejection", note);
    }
  });

  it("reports a quota refusal as the provider being at capacity", async () => {
    const result = await run({ tool: "report_result", args: {}, limited: true }, { tools: report }).done;
    expect(result.status).toBe("error");
    expect(result.error).toContain("Quota exceeded");
    expect(isCapacityError(result.error)).toBe(true);
  });
});

describe("agy's models", () => {
  it("lists the models agy offers", async () => {
    const { models, error } = await agyCatalog();
    expect(error).toBeNull();
    expect(models.map(m => m.selector)).toEqual(["antigravity/gemini-4-argon-high", "antigravity/gemini-3.8-flash-medium"]);
    expect(models[1]?.name).toBe("Gemini 3.8 Flash (Medium)");
    expect(models[0]?.provider).toBe("antigravity");
  });

  it("says when agy is not signed in", async () => {
    process.env["FAKE_AGY_SIGNED_OUT"] = "1";
    try {
      const { models, error } = await agyCatalog();
      expect(models).toEqual([]);
      expect(error).toContain("not signed in");
    } finally {
      delete process.env["FAKE_AGY_SIGNED_OUT"];
    }
  });

  it("reads only slug-and-name lines", () => {
    expect(parseAgyModels("Available models:\n\ngemini-x  Gemini X\ngemini-y\tGemini Y (High)\n")).toEqual([
      { selector: "antigravity/gemini-x", provider: "antigravity", name: "Gemini X", contextWindow: null, cost: null },
      { selector: "antigravity/gemini-y", provider: "antigravity", name: "Gemini Y (High)", contextWindow: null, cost: null },
    ]);
  });
});
