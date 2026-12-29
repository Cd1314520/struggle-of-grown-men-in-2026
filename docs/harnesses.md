# Harnesses

Every piece of agent work is one process started by `runWorker` (`src/worker.ts`) with a prompt, a working directory, the built-in tools it may use, and the host tools it reports through. Which program runs it follows from the stage's model in `models.<stage>`:

| Model | Harness | Client |
|---|---|---|
| `claude-code/<model>`: `claude-code/opus`, `claude-code/sonnet`, `claude-code/default`, or a full model name such as `claude-code/claude-opus-5-5` | Claude Code, `claude -p`, signed in as `claude auth status` shows | `src/claude.ts` |
| `codex/<model>`: `codex/gpt-6-luna`, `codex/gpt-6-sol`, or `codex/default` for Codex's own default | Codex, `codex exec --json`, signed in under the app's own `CODEX_HOME` (`data/codex`, `bun run codex:login`) | `src/codex.ts` |
| `antigravity/<model>`: `antigravity/gemini-3.8-flash-medium`, `antigravity/gemini-4-argon-high` (the slugs `agy models` lists), or `antigravity/default` | Google's Antigravity CLI, `agy` headless with stream-json in and out (no `-p`: the prompt comes on stdin), signed in by running `agy` once in a terminal (the sign-in is kept in the system keyring) | `src/antigravity.ts` |
| anything else, or null (omp's default) | omp, `omp --mode rpc` | `src/omp.ts` |

Each stage picks its own, so filling can stay on omp while assessing runs on Claude Code or Codex. Settings → Models lists all three: omp's own listing, Claude Code's aliases once `claude` is signed in, and the models Codex shows in its picker (`codex debug models`) once the app's Codex home is signed in. Setup requires only the harnesses the stages use, and `npx` when a Claude Code or Codex model fills applications.

The Codex binary is `AUTO_APPLY_CODEX` if set, else `codex` on the PATH, else (on Windows) the Codex desktop app's own CLI, found once through `Get-AppxPackage OpenAI.Codex`.

The agy binary is `AUTO_APPLY_AGY` if set, else `agy` on the PATH, else `%LOCALAPPDATA%gyingy.exe`, where its installer puts it (`irm https://antigravity.google/cli/install.ps1 | iex`).

A Codex or Claude Code model takes a reasoning effort as an `@<effort>` suffix (low, medium, high, xhigh, max): `codex/gpt-6.1-terra@low` sets Codex's `model_reasoning_effort`, `claude-code/claude-sonnet-5-5@low` passes `--effort low`. agy's models carry it in their name (`antigravity/gemini-3.8-flash-low`).

## Antigravity (agy)

agy takes MCP servers only from files, so each worker writes the host server (and, for a browser worker, Playwright's) into `.agents/mcp_config.json` in its working directory for the run, and removes it afterwards (putting back one that was there, kept meanwhile as `mcp_config.json.auto-apply.bak`). Workers that share a directory (`data/work`) start there one at a time; fills each have their own job directory. The host tools are loaded eagerly; Playwright's are reached through agy's `call_mcp_tool`, with `browser_close`, `browser_fill_form` and `browser_run_code_unsafe` disabled. The prompt, with `prompts/system.md` first, goes in on stdin as one stream-json `user` message, since a fill prompt is longer than a Windows command line may be, and stdin stays open until the `result` event, since agy ends the session when it closes. Tools are approved with `--dangerously-skip-permissions`; agy has no flag that limits a worker to the built-ins it was given, but its deny rules hold even then: a worker given no file-writing tool runs with `--settings {"permissions":{"deny":["write_file(*)","command(*)"]}}` (only `write_file(*)` when it has `bash`), so it can neither write files nor run commands; one given `write` or `edit` but not `bash` (fill, questionnaire, prep, track, locate, discover) writes files and still may not run commands, nor write agy's own configuration (`.agents/` in its directory, `~/.gemini/`), where a hook or an MCP server would run one for it. Checked against agy 1.6.4: files are written and edited, and each refusal names the deny rule. agy's file tools are not limited to the working directory. agy also has its own browser and web tools (`open_browser_url`, `browser_click_element`, `search_web`, ...) and no setting turns them off: a browser worker is told not to use them, and a step that does is logged as an error. The owner's own agy settings and MCP servers (`~/.gemini/`, plugins) still load, and where two configs use one name agy keeps the server already running, so the app's Playwright server has a name of its own, `application_browser` (`BROWSER_SERVER` in `src/tool-schema.ts`, the same for all harnesses). agy has no rule for "every server but these", and a deny rule wins over any allow rule, so each run denies the owner's servers one by one (`mcp(<name>/*)`): those in `agy mcp list`, and those of installed plugins, which that command leaves out, from `agy plugin list --json`. A plugin's server runs as `<plugin>_<server>`, the plugin named by its directory. Neither command lists plugins registered through a `plugins.json` or kept in the working directory's `.agents/plugins/`, so their servers are not denied; the prompt says that only `host` and `application_browser` belong to the task, and a step that calls another server is logged as an error. A `result` with a status other than `SUCCESS` is an error; one about a quota (`RESOURCE_EXHAUSTED`, "quota exceeded", "Individual quota reached") counts as capacity, and so does agy (or any harness) not being installed or signed in, so the work moves to the next model. Checked against agy 1.6.5 on a local page: with servers named `browser` and `playwright` in the owner's config, the browser calls went to `application_browser`, and calls to those two were refused by the deny rules, as were calls to a plugin's server.

## Usage limits and fallbacks

When a provider refuses work for capacity, the work moves to the next model or account that can take it, and the app pauses only when none can (`src/providers.ts`, `watchCapacity` in `src/scheduler.ts`). agy counts as two providers, since it keeps two quotas: `antigravity:gemini` for the Gemini models and `antigravity:claude-gpt` for the Claude and GPT models. With Gemini out, `antigravity/claude-sonnet-4-6` can still take the work.

```yaml
fallback: [codex/gpt-6-sol]          # every stage's fallbacks, in order
claudeAccounts: [C:/claude-account-2] # extra Claude sign-ins, each tried for a Claude Code model
models:
  fill: claude-code/opus
  fallback:
    prep: [codex/gpt-6-luna, claude-code/haiku] # replaces the global list for prep
```

- **The chain.** A stage's work may run on its own model, then each of its fallbacks: `models.fallback.<stage>` (one model or a list) when the stage has one, which replaces the global `fallback` rather than adding to it, else the global `fallback`. Each model is in the chain once. A Claude Code model is tried on each account in turn: Claude Code's own sign-in first, then every directory in `claudeAccounts` that has been signed in (`CLAUDE_CONFIG_DIR=<dir> claude`, then `/login`, which writes `<dir>/.credentials.json`). A worker named after no stage says which one it runs for (`stage`: the answer bank runs on `models.recheck`).
- **Providers out.** Limits belong to an account, not a model, so they are kept per provider: `codex`, `antigravity`, `claude:default`, `claude:<dir>` or `omp` (`limit.<provider>` in kv). Any capacity refusal (`isCapacityError` in `src/errors.ts`: a usage limit, an overload, a 429) marks the provider that served the worker out until 30 seconds after the reset it names (`limitResetsAt`: Claude Code's `resets <ISO time>`; Codex's "try again at 11:58 PM", read as this machine's local time, or a dated one; "try again in 2 hours"; agy's "Resets in 1h57m57s"), or for 5 minutes when it names none. New work of a stage starts on the first choice in its chain whose provider is not out, and goes back to the stage's own model once that one is back.
- **Most stages.** `withFallback` runs a worker that was refused for capacity again at once, with the same prompt and host tools, on the next choice that is not out, unless it called a host tool before the refusal: it may have changed something already (a prep that handed in its resume), so its caller handles the refusal as before, and the next worker of that stage starts on the fallback.
- **Fill.** A browser worker may have filled half a form, so it is not rerun in place. `fillChoice` (`src/fill.ts`) picks the model and account before the prompt is written, since the prompt and tools follow the harness (omp's browser or Playwright's). A fill refused for capacity stops as before (the same draft goes back in the fill queue) and resumes on the next choice, with the resuming brief and the checkpoint the first worker saved.
- **Pausing.** While some choice in the stage's chain is not out, a refusal does not pause the app. When every one is, all agent work waits until the first of them is back (`backOff(until)` in `src/limits.ts`), instead of the doubling pause of up to an hour that a worker with no stage gets. The pause covers every stage.

Settings → Models does not show fallbacks or accounts: they are set in `config.local.yml` (or `config.yml`). Setup counts the fallback models when it checks which harnesses and tools are needed.

## Token use

Each worker run logs what its CLI says it used, as a `usage` event (`logUsage` in `src/db.ts`): `input` tokens read at full price (cache writes included), `cached` tokens read from the provider's cache, and `output` tokens. `GET /api/usage?days=7` adds them up by stage and model.

- **Claude Code** reports a total and a dollar figure when a run finishes. A run stopped before that (a fill ends that way once it reports its result) is summed from the responses it had reported; its input and cached counts are exact, its output count runs short, and it is marked `partial`.
- **Codex** keeps a running total in the thread's session file, which survives a stopped run. The app reads the last total there, with the percent of the 5-hour and weekly allowance used (`window`, `week`), and deletes the file.
- **agy** reports a total only in its closing event, so a stopped run logs nothing.

Two caps stop work that is costing more than it is likely to return: `limits.fillSteps` (browser steps one fill may take in a sitting) and `limits.locateSteps` (searches and page reads a posting may cost the web-search agent, counted over its batch).

## What each harness is given

| | omp | Claude Code | Codex |
|---|---|---|---|
| Host tools | `set_host_tools` over the RPC channel | an MCP server ("host") the app serves on a private localhost port, with a token, for the worker's lifetime: `mcp__host__<name>` | the same server through `-c mcp_servers.host.*`: the token in an environment variable (`bearer_token_env_var`), `required`, tools pre-approved (`default_tools_approval_mode = "approve"`), a 48-hour tool timeout |
| `read` | `read` | `Read`, `Glob` | its shell, in a `read-only` sandbox |
| `write`, `edit`, `bash` | the same | `Write`, `Edit`, `Bash` | its shell and patch tool, in a `workspace-write` sandbox whose only writable root is the working directory (TMP excluded) |
| `web_search` | `web_search` | `WebSearch`, `WebFetch` | `web_search = "live"` (otherwise `"disabled"`) |
| `eval` | its JavaScript session | none (see the fill worker below) | none, as for Claude Code |
| Browser | omp's browser tool over CDP | Playwright's MCP server (`@playwright/mcp`, pinned in `src/claude.ts`), started with `--cdp-endpoint`, `--no-webmcp` and `--caps vision` | the same server, through `-c mcp_servers.application_browser.*` |
| Permissions | `approvalMode: yolo` | `--permission-mode dontAsk` with allow rules (`allowRules` in `src/claude.ts`): the host and browser servers, files in the working directory (a browser worker also reads `data/screenshots`), and the web or shell tools it was given; anything else is refused. `bash`, which only the resume import has, is not limited to a folder | `approval_policy = "never"` inside the sandbox above; on Windows `windows.sandbox = "elevated"` (without it every command is refused) |
| Isolation | `--no-extensions --no-rules --no-skills --no-lsp` | `--setting-sources ""` (no CLAUDE.md, settings, hooks or plugins), `--strict-mcp-config`, `--disable-slash-commands`, `--no-chrome` | its own `CODEX_HOME` (`data/codex`), because `--ignore-user-config` still loads the owner's `~/.codex/AGENTS.md`; plus `--ignore-user-config --ignore-rules --ephemeral`; and no skills: Codex also finds them in `~/.agents/skills`, under the home directory rather than `CODEX_HOME`, so `skills.include_instructions = false` keeps every skill out of the prompt (checked with `codex debug prompt-input` on codex-cli 0.164; `features.skip_host_skill_discovery` does not stop that search and only adds an unstable-feature warning) |
| System prompt | `prompts/system.md` appended | the same, plus a line naming the `mcp__host__` prefix | `prompts/system.md` and a line about the "host" server, ahead of the task on stdin |
| Time limit | `--max-time` | a timer in the client that stops the process | the same |
| Abort | an `abort` frame, then a kill after 3 s | SIGTERM, then SIGKILL after 3 s | the same |
| Transcript | `data/sessions/<worker>/` | Claude Code's own store (`~/.claude/projects/`); the session id is in the log line of any worker that does not complete | none (`--ephemeral`); the thread id is in the log line of any worker that does not complete |
| Activity log | omp's `intent` per tool call | the tool and what it acts on (a description, element, URL, query or path; never typed text) | each command (without its shell wrapper), browser tool, web search and file change, the same way |
| Capacity | errors matched by `isCapacityError` | the same, plus a rejected `rate_limit_event` and "You've hit your … limit" | the same, from its `error` and `turn.failed` events |

During a worker run the host drains stderr continuously, retaining only the latest 8 KiB for an unexpected exit's five-line diagnostic. An early Codex MCP startup failure or Antigravity sign-in error is still recognized after it leaves that tail.

## The fill worker

All three harnesses drive the same browser through the same scoped pacing proxy (`src/cdp-proxy.ts`), so tab scoping, input pacing and checkpoints are the same. What differs is in the prompt: `prompts/fill.md` takes its browser section from `prompts/browser-omp.md`, or from `prompts/browser-playwright.md` for Claude Code and Codex, which both drive Playwright's MCP server.

- **Prefill.** omp's fill agent imports `src/prefill.ts` into its JavaScript session. Claude Code and Codex have no such session, and Playwright's `browser_run_code_unsafe` runs code in a sandbox that cannot import a module, so a Claude Code or Codex fill worker gets a `prefill` host tool instead: the app runs the same script against the tab over CDP (`src/cdp-tab.ts`), through the scoped proxy, so its input is paced like the agent's.
- **Typing.** Playwright's `browser_type` sets a value all at once unless it is given `slowly: true`; the prompt requires it. `browser_fill_form`, `browser_close` and `browser_run_code_unsafe` are disallowed outright. A long answer typed in pieces needs `End` pressed before each later piece, since Playwright types at the caret.
- **WebMCP.** omp's browser adds `navigator.modelContext` unless the prompt's init script removes it; Playwright's server is started with `--no-webmcp`, and adds nothing to `navigator`.
- **Proxy.** Playwright asks for `/json/version/` and expects a page it creates to be announced before `Target.createTarget` replies; the scoped proxy allows both.

## Writing free-text answers

Workers load no skills, so those that edit candidate prose receive `prompts/humanizer.md` (MIT, `prompts/humanizer.LICENSE`) in the prompt. Rechecks and fills that may draft a free-text answer or required cover letter get the same editing rules on every harness. Verification-only fills omit them, as do fills where the candidate writes the prose and cover-letter drafting is off. This saves about 8,000 input tokens on each such fill. Answers copied from the answer bank or candidate details stay unchanged.

## Differences that remain

- **Prefill timing.** A Claude Code fill waits for the prefill tool's reply (up to a few minutes on a long form) as one tool call; omp runs it as one `eval` call with a 180-second timeout.
- **Instructions, not enforcement.** Typing slowly, clicking before typing, and never setting values through `browser_evaluate` are prompt rules under both harnesses; Playwright's server cannot refuse a fast `browser_type` or close a tab through `browser_tabs` while allowing its other uses.
- **Model choice.** Claude Code has no model listing, so Settings shows its aliases (which follow the newest model of each family) with no prices; a full model name can be typed.
- **Verified locally, not on live sites.** A Claude Code fill has been run end to end against a local form through the scoped proxy (prefill, a dropdown, a free-text answer, the report), not yet against Greenhouse, Workday or a real CAPTCHA. The fill prompt's site-specific advice was written against omp's browser.
- **Codex, verified only in part.** A Codex worker has run against the real CLI (codex-cli 0.164) on Windows: a shell read and write in its sandbox and a host-tool call. A Codex fill against a real form, and a run in a freshly signed-in `data/codex` home (whose elevated sandbox may need setting up again), have not been tried yet.
