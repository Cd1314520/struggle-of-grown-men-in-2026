// Long-lived, real (headed) Chromes, each on its own virtual display with a persistent profile.
// omp attaches to one over CDP, so logins, cookies and half-filled tabs outlive any worker.
// Every function takes the browser's number (see browserSlot in config.ts); 0 is the original.
// On Windows there is no virtual display: each Chrome is an ordinary window on the desktop, taken
// over by hand where it is, so Xvfb and the noVNC view are left out.
import { existsSync, mkdirSync } from "node:fs";
import { connect } from "node:net";
import { join } from "node:path";
import { browserSlot, config } from "./config";
import { logEvent } from "./db";
import { startCdpProxy, type CdpProxy } from "./cdp-proxy";
import { connectTab } from "./cdp-tab";

// The /json/list fields read here.
interface CdpTab {
  id: string;
  type: string;
  title: string;
  url: string;
  webSocketDebuggerUrl: string;
}
interface ScreenshotReply {
  id?: number;
  result?: { data?: string };
}

const cdp = (slot: number) => `http://127.0.0.1:${browserSlot(slot).cdpPort}`;

async function cdpAlive(slot: number) {
  try {
    const res = await fetch(`${cdp(slot)}/json/version`, { signal: AbortSignal.timeout(2500) });
    if (!res.ok) return false;
    return true;
  } catch {
    return false;
  }
}

// A leftover socket file does not mean an X server is listening; try to connect.
const displayAlive = (display: string) =>
  new Promise<boolean>(resolve => {
    const sock = connect(`/tmp/.X11-unix/X${display.replace(":", "")}`);
    sock.once("connect", () => {
      sock.destroy();
      resolve(true);
    });
    sock.once("error", () => {
      resolve(false);
    });
  });

const WINDOWS = process.platform === "win32";

const detached = (cmd: string[], env: Record<string, string | undefined>) => {
  Bun.spawn(cmd, { stdin: "ignore", stdout: "ignore", stderr: "ignore", env, detached: true }).unref();
};

// Where Chrome's installers put it on Windows, machine-wide or for the user alone.
export function chromeBinary(): string | null {
  if (!WINDOWS) return Bun.which("google-chrome");
  const roots = [process.env["PROGRAMFILES"], process.env["PROGRAMFILES(X86)"], process.env["LOCALAPPDATA"]];
  for (const root of roots) {
    const exe = root && join(root, "Google", "Chrome", "Application", "chrome.exe");
    if (exe && existsSync(exe)) return exe;
  }
  return Bun.which("chrome");
}

const portOpen = (port: number) =>
  new Promise<boolean>(resolve => {
    const sock = connect(port, "127.0.0.1");
    sock.once("connect", () => {
      sock.destroy();
      resolve(true);
    });
    sock.once("error", () => {
      resolve(false);
    });
  });

// noVNC view of the virtual display, for taking over a tab by hand. Localhost only.
async function ensureVnc(slot: number) {
  const { display, vncPort } = browserSlot(slot);
  if (WINDOWS || !vncPort || !(await displayAlive(display))) return;
  const rfb = vncPort - 180; // 6080 -> 5900
  if (!(await portOpen(rfb)))
    detached(["x11vnc", "-display", display, "-localhost", "-rfbport", String(rfb), "-forever", "-shared", "-nopw", "-quiet"], process.env);
  if (!(await portOpen(vncPort))) detached(["websockify", "--web", "/usr/share/novnc", `127.0.0.1:${vncPort}`, `127.0.0.1:${rfb}`], process.env);
}

export async function ensureChrome(slot = 0) {
  if (await cdpAlive(slot)) {
    // A worker is about to take this browser: off the desktop again, if the owner left it on screen.
    await showWindows(slot, false);
    return ensureVnc(slot);
  }
  const { window } = config.chrome;
  const { display, cdpPort, profile } = browserSlot(slot);
  if (!WINDOWS && !(await displayAlive(display))) {
    detached(["Xvfb", display, "-screen", "0", `${window[0]}x${window[1]}x24`, "-nolisten", "tcp"], process.env);
    for (let i = 0; i < 20 && !(await displayAlive(display)); i++) await Bun.sleep(150);
    if (!(await displayAlive(display))) throw new Error(`Xvfb did not start on display ${display}`);
  }
  const chrome = chromeBinary();
  if (!chrome) throw new Error("Chrome is not installed");
  mkdirSync(profile, { recursive: true });
  detached(
    [
      chrome,
      `--user-data-dir=${profile}`,
      "--disk-cache-size=268435456", // 256 MiB HTTP disk cache budget, not a profile quota.
      `--remote-debugging-port=${cdpPort}`,
      "--remote-debugging-address=127.0.0.1",
      `--window-size=${window[0]},${window[1]}`,
      offscreen() ? `--window-position=${OFFSCREEN},${OFFSCREEN}` : "--window-position=0,0",
      "--no-first-run",
      "--no-default-browser-check",
      "--disable-session-crashed-bubble",
      "--password-store=basic",
      "--lang=en-US",
      // Vulkan reaches the machine's actual GPU through its render node (/dev/dri/renderD128),
      // providing genuine hardware WebGL and WebGL2 acceleration under Xvfb without spoofing.
      // Windows Chrome already reaches the GPU through its default ANGLE backend (Direct3D). There the
      // browsers are real windows, stacked at 0,0 and under the owner's own: Chrome stops painting a
      // covered one (document hidden, no animation frames), and every click then waits to time out.
      ...(WINDOWS
        ? [
            "--disable-features=CalculateNativeWinOcclusion",
            "--disable-backgrounding-occluded-windows",
            "--disable-renderer-backgrounding",
            "--disable-background-timer-throttling",
          ]
        : ["--use-gl=angle", "--use-angle=vulkan", "--enable-features=Vulkan", "--ignore-gpu-blocklist"]),
      "about:blank",
    ],
    { ...process.env, DISPLAY: display },
  );
  for (let i = 0; i < 40; i++) {
    if (await cdpAlive(slot)) {
      logEvent("system", WINDOWS ? `Chrome started, CDP port ${cdpPort}` : `Chrome started on display ${display}, CDP port ${cdpPort}`);
      return ensureVnc(slot);
    }
    await Bun.sleep(250);
  }
  throw new Error(`Chrome did not come up on CDP port ${cdpPort}`);
}

export async function tabs(slot = 0): Promise<{ id: string; title: string; url: string; ws: string }[]> {
  if (!(await cdpAlive(slot))) return [];
  const res = await fetch(`${cdp(slot)}/json/list`, { signal: AbortSignal.timeout(3000) });
  if (!res.ok) return [];
  const list = (await res.json()) as CdpTab[];
  return list.filter(t => t.type === "page").map(t => ({ id: t.id, title: t.title, url: t.url, ws: t.webSocketDebuggerUrl }));
}

export async function openTab(slot = 0): Promise<string> {
  const res = await fetch(`${cdp(slot)}/json/new?about:blank`, { method: "PUT", signal: AbortSignal.timeout(3000) });
  if (!res.ok) throw new Error(`Could not create application tab (${res.status})`);
  const created: unknown = await res.json();
  if (!created || typeof created !== "object" || !("id" in created) || typeof created.id !== "string" || !created.id)
    throw new Error("CDP did not return a valid new tab id");
  return created.id;
}

// Close one exact application page only when its caller's durable ownership check still passes.
// Never close the final page: Chromium may otherwise exit with the browser.
export async function closeApplicationTab(slot: number, tabId: string, stillOwned: () => boolean): Promise<void> {
  if (!tabId) return;
  const listed = await fetch(`${cdp(slot)}/json/list`, { signal: AbortSignal.timeout(250) }).catch(() => null);
  if (!listed?.ok) return;
  const pages = (await listed.json().catch(() => null)) as CdpTab[] | null;
  if (!Array.isArray(pages) || pages.filter(tab => tab.type === "page").length <= 1) return;
  if (!pages.some(tab => tab.type === "page" && tab.id === tabId) || !stillOwned()) return;
  await fetch(`${cdp(slot)}/json/close/${encodeURIComponent(tabId)}`, { signal: AbortSignal.timeout(250) }).catch(() => {
    // Best effort: the page may already have closed, or CDP may be unavailable.
  });
}

// Clears cookies and site storage ONLY for the exact origin currently loaded in `tabId`, via the
// trusted host CDP connection (workers cannot call Storage.clearDataForOrigin through the proxy).
export async function clearOriginSession(slot: number, tabId: string): Promise<{ origin: string }> {
  const tab = (await tabs(slot)).find(t => t.id === tabId);
  if (!tab?.ws) throw new Error("Application tab not found");
  const parsed = new URL(tab.url);
  if (!["http:", "https:"].includes(parsed.protocol)) throw new Error("Current tab is not an HTTP(S) page");
  const origin = parsed.origin;
  await new Promise<void>((resolve, reject) => {
    const ws = new WebSocket(tab.ws);
    const timer = setTimeout(() => {
      ws.close();
      reject(new Error("Timed out clearing site session"));
    }, 8000);
    ws.onopen = () => {
      ws.send(
        JSON.stringify({
          id: 1,
          method: "Storage.clearDataForOrigin",
          params: { origin, storageTypes: "cookies,local_storage,indexeddb,cache_storage,websql" },
        }),
      );
    };
    ws.onmessage = ev => {
      const msg = JSON.parse(String(ev.data)) as { id?: number; error?: { message?: string } };
      if (msg.id !== 1) return;
      clearTimeout(timer);
      ws.close();
      if (msg.error) reject(new Error(msg.error.message ?? "Could not clear site storage"));
      else resolve();
    };
    ws.onerror = () => {
      clearTimeout(timer);
      reject(new Error("Could not connect to tab to clear site session"));
    };
  });
  return { origin };
}

export interface SubmitPostRecord {
  method: string;
  url: string;
  status: number | null;
  errorText: string | null;
  bodyError: string | null;
  at: string;
}
export interface SubmitWatcher {
  posts: () => SubmitPostRecord[];
  close: () => void;
}

// Extracts top-level error messages from a JSON API/GraphQL error body without echoing form answers.
function extractBodyError(body: string, status: number | null): string | null {
  const trimmed = body.trim();
  if (!trimmed) return status !== null && status >= 400 ? "(empty response body)" : null;
  try {
    const parsed: unknown = JSON.parse(trimmed);
    if (parsed && typeof parsed === "object") {
      const obj = parsed as Record<string, unknown>;
      if (Array.isArray(obj["errors"]) && obj["errors"].length > 0) {
        const msgs = obj["errors"]
          .slice(0, 3)
          .map(e =>
            e && typeof e === "object" && typeof (e as Record<string, unknown>)["message"] === "string" ? (e as Record<string, unknown>)["message"] : String(e),
          )
          .join("; ");
        return msgs.slice(0, 240);
      }
      for (const key of ["error", "message", "detail", "title"]) {
        if (typeof obj[key] === "string" && obj[key].trim()) return obj[key].trim().slice(0, 240);
      }
    }
  } catch {
    if (status !== null && status >= 400)
      return trimmed
        .replace(/<[^>]+>/g, " ")
        .replace(/\s+/g, " ")
        .trim()
        .slice(0, 240);
  }
  return status !== null && status >= 400 ? trimmed.slice(0, 240) : null;
}

const MUTATION_METHODS = new Set(["POST", "PUT", "PATCH"]);
const IGNORED_TELEMETRY_HOST =
  /(?:google-analytics|googletagmanager|doubleclick|segment|sentry|datadoghq|fullstory|hotjar|mixpanel|amplitude|clarity\.ms|facebook\.com|linkedin\.com\/px)/i;

// Passively records non-GET requests (status + sanitized URL + error snippet) on `tabId` after
// final submit is approved so silent failures (no POST, HTTP 422/500, GraphQL errors) are visible.
export async function watchSubmitNetwork(slot: number, tabId: string): Promise<SubmitWatcher> {
  const tab = (await tabs(slot)).find(t => t.id === tabId);
  if (!tab?.ws) return { posts: () => [], close: () => {} };
  const records = new Map<string, SubmitPostRecord>();
  const pendingBodies = new Map<number, string>();
  let nextId = 10;
  let closed = false;
  const ws = new WebSocket(tab.ws);
  const sanitize = (raw: string) => {
    try {
      const u = new URL(raw);
      return `${u.origin}${u.pathname}`;
    } catch {
      return raw.slice(0, 120);
    }
  };
  ws.onopen = () => {
    if (closed) return;
    ws.send(JSON.stringify({ id: 1, method: "Network.enable", params: { maxPostDataSize: 0 } }));
  };
  ws.onmessage = ev => {
    if (closed) return;
    let msg: { id?: number; method?: string; params?: Record<string, unknown>; result?: { body?: string; base64Encoded?: boolean } };
    try {
      msg = JSON.parse(String(ev.data)) as typeof msg;
    } catch {
      return;
    }
    if (msg.id !== undefined && pendingBodies.has(msg.id)) {
      const reqId = pendingBodies.get(msg.id);
      pendingBodies.delete(msg.id);
      const rec = reqId ? records.get(reqId) : undefined;
      if (rec && typeof msg.result?.body === "string") {
        const text = msg.result.base64Encoded ? Buffer.from(msg.result.body, "base64").toString("utf8") : msg.result.body;
        rec.bodyError = extractBodyError(text, rec.status);
      }
      return;
    }
    const p = msg.params;
    if (!msg.method || !p) return;
    if (msg.method === "Network.requestWillBeSent") {
      const req = p["request"] as { method?: string; url?: string } | undefined;
      const reqId = typeof p["requestId"] === "string" ? p["requestId"] : "";
      if (!reqId || !req?.method || !req.url || !MUTATION_METHODS.has(req.method.toUpperCase())) return;
      if (IGNORED_TELEMETRY_HOST.test(req.url)) return;
      records.set(reqId, {
        method: req.method.toUpperCase(),
        url: sanitize(req.url),
        status: null,
        errorText: null,
        bodyError: null,
        at: new Date().toISOString(),
      });
    } else if (msg.method === "Network.responseReceived") {
      const reqId = typeof p["requestId"] === "string" ? p["requestId"] : "";
      const rec = records.get(reqId);
      const res = p["response"] as { status?: number; mimeType?: string } | undefined;
      if (!rec || !res || typeof res.status !== "number") return;
      rec.status = res.status;
      const isJson = typeof res.mimeType === "string" && res.mimeType.includes("json");
      if (res.status >= 400 || (isJson && /graphql|submit|apply|application/i.test(rec.url))) {
        const id = ++nextId;
        pendingBodies.set(id, reqId);
        if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ id, method: "Network.getResponseBody", params: { requestId: reqId } }));
      }
    } else if (msg.method === "Network.loadingFailed") {
      const reqId = typeof p["requestId"] === "string" ? p["requestId"] : "";
      const rec = records.get(reqId);
      if (rec && typeof p["errorText"] === "string") rec.errorText = p["errorText"];
    }
  };
  return {
    posts: () => [...records.values()].slice(-20),
    close: () => {
      closed = true;
      try {
        ws.close();
      } catch {}
    },
  };
}
export async function activateApplicationTab(slot: number, tabId: string): Promise<void> {
  if (!tabId.trim()) throw new Error("Cannot activate a blank application tab ID");
  const listed = await fetch(`${cdp(slot)}/json/list`, { signal: AbortSignal.timeout(1500) });
  if (!listed.ok) throw new Error(`Could not inspect application tabs (${listed.status})`);
  const existing = (await listed.json()) as CdpTab[];
  if (!existing.some(tab => tab.id === tabId && tab.type === "page")) throw new Error("Saved application tab is missing; request application recovery instead");
  const res = await fetch(`${cdp(slot)}/json/activate/${encodeURIComponent(tabId)}`, {
    signal: AbortSignal.timeout(1500),
  });
  if (!res.ok) throw new Error(`Could not activate application tab (${res.status})`);
}

export interface JobBrowser extends CdpProxy {
  tabId: string;
  reused: boolean;
}

// HTTP /json/new creates a target; activating an existing tab does not constrain
// browser.open's adoption. Expose only this job's target through a private proxy.
export async function prepareJobBrowser(slot: number, checkpointTabId: string | null, excludedTargets: ReadonlySet<string>): Promise<JobBrowser> {
  if (checkpointTabId && excludedTargets.has(checkpointTabId))
    throw new Error("Checkpoint tab is also assigned to another application; inspect the conflicting drafts before resuming");
  const existing = await tabs(slot);
  const saved = checkpointTabId ? existing.find(tab => tab.id === checkpointTabId) : undefined;
  let tabId = saved?.id;
  if (!tabId) {
    const res = await fetch(`${cdp(slot)}/json/new?about:blank`, { method: "PUT" });
    if (!res.ok) throw new Error(`Could not create isolated application tab (${res.status})`);
    const created: unknown = await res.json();
    if (
      !created ||
      typeof created !== "object" ||
      !("id" in created) ||
      typeof created.id !== "string" ||
      !created.id ||
      excludedTargets.has(created.id) ||
      existing.some(tab => tab.id === created.id)
    )
      throw new Error("CDP did not create a distinct application target");
    tabId = created.id;
  }
  const preexistingTargets = new Set(existing.map(tab => tab.id).filter(id => id !== tabId));
  return { ...startCdpProxy(slot, { targetId: tabId, excludedTargets, preexistingTargets }), tabId, reused: Boolean(saved) };
}

// Retain tabs referenced by durable draft checkpoints, even when their slot is reused. Tabs that
// are `givenUp` are closed outright; of the rest that nothing protects, the `keep` most recent stay.
export async function pruneTabs(slot: number, keep: number, protectedIds: ReadonlySet<string> = new Set(), givenUp: ReadonlySet<string> = new Set()) {
  const open = await tabs(slot);
  const stray = open.filter(t => !protectedIds.has(t.id) && !givenUp.has(t.id)).slice(keep);
  for (const tab of [...open.filter(t => givenUp.has(t.id)), ...stray])
    await fetch(`${cdp(slot)}/json/close/${tab.id}`).catch(() => {
      /* tab already closed or browser gone */
    });
}

// PNG of a tab (default: the most recently used real page), for the live view in the UI.
// With chrome.offscreen on Windows, each browser's windows sit off the desktop (-32000,-32000) while
// workers use them, and come back to the top left only while the owner inspects one by hand. Chrome
// keeps painting a window there (the page stays visible and animation frames run), since occlusion
// tracking is off; a minimized window would stop painting instead.
const OFFSCREEN = -32000;
export const offscreen = () => WINDOWS && config.chrome.offscreen === true;

// Every top-level window of browser `slot` moves on screen or off it. Best effort: a browser that is
// not running, or a window that will not move, is left as it is.
export async function showWindows(slot: number, visible: boolean): Promise<void> {
  if (!offscreen() || !(await cdpAlive(slot))) return;
  const at = visible ? 0 : OFFSCREEN;
  try {
    const version = (await (await fetch(`${cdp(slot)}/json/version`, { signal: AbortSignal.timeout(1500) })).json()) as { webSocketDebuggerUrl?: string };
    const pages = await tabs(slot);
    if (!version.webSocketDebuggerUrl || !pages.length) return;
    const ws = new WebSocket(version.webSocketDebuggerUrl);
    const waiting = new Map<number, (result: Record<string, unknown> | null) => void>();
    let next = 0;
    ws.onmessage = ev => {
      const msg = JSON.parse(String(ev.data)) as { id?: number; result?: Record<string, unknown> };
      if (msg.id !== undefined) waiting.get(msg.id)?.(msg.result ?? null);
    };
    const send = (method: string, params: Record<string, unknown>) =>
      new Promise<Record<string, unknown> | null>(resolve => {
        const id = ++next;
        const timer = setTimeout(() => {
          resolve(null);
        }, 3000);
        waiting.set(id, result => {
          clearTimeout(timer);
          resolve(result);
        });
        ws.send(JSON.stringify({ id, method, params }));
      });
    await new Promise<void>((resolve, reject) => {
      ws.onopen = () => {
        resolve();
      };
      ws.onerror = () => {
        reject(new Error("CDP connection failed"));
      };
    });
    const windows = new Set<number>();
    for (const page of pages) {
      const found = await send("Browser.getWindowForTarget", { targetId: page.id });
      if (typeof found?.["windowId"] === "number") windows.add(found["windowId"]);
    }
    for (const windowId of windows) {
      await send("Browser.setWindowBounds", { windowId, bounds: { windowState: "normal" } });
      await send("Browser.setWindowBounds", { windowId, bounds: { left: at, top: at } });
    }
    ws.close();
  } catch {
    // left where it is
  }
}

export async function screenshot(slot = 0, tabId?: string): Promise<Uint8Array | null> {
  const all = await tabs(slot);
  const tab = tabId !== undefined ? all.find(t => t.id === tabId) : (all.find(t => !t.url.startsWith("about:") && !t.url.startsWith("chrome")) ?? all[0]);
  if (!tab?.ws) return null;
  return new Promise(resolve => {
    const ws = new WebSocket(tab.ws);
    const timer = setTimeout(() => {
      ws.close();
      resolve(null);
    }, 8000);
    ws.onopen = () => {
      ws.send(JSON.stringify({ id: 1, method: "Page.captureScreenshot", params: { format: "png" } }));
    };
    ws.onmessage = ev => {
      const msg = JSON.parse(String(ev.data)) as ScreenshotReply;
      if (msg.id !== 1) return;
      clearTimeout(timer);
      ws.close();
      resolve(msg.result?.data ? Buffer.from(msg.result.data, "base64") : null);
    };
    ws.onerror = () => {
      clearTimeout(timer);
      resolve(null);
    };
  });
}

// The visible text of one tab, read through the job's CDP proxy (`port`): what the page says, for checking a worker's claim.
export async function pageText(port: number, tabId: string): Promise<string> {
  const tab = await connectTab(port, tabId);
  try {
    const text = await tab.evaluate("document.body ? document.body.innerText : ''");
    return typeof text === "string" ? text : "";
  } finally {
    tab.close();
  }
}
