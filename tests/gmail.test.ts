import { afterEach, describe, expect, it, spyOn } from "bun:test";
import { rejects } from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { decryptPassword, encryptPassword, isEncrypted } from "../src/account-crypto";
import { config, PROFILE } from "../src/config";
import { kvDelete, kvGet, kvSet } from "../src/db";
import {
  applicationMailbox,
  authUrl,
  checkOAuthState,
  exchangeCode,
  GmailSendError,
  gmailStatus,
  search,
  searchPage,
  sendOutreach,
  threadMail,
} from "../src/gmail";

// A stored Gmail token as it reads once decrypted (tokens saved before encryption are plain).
const token = (key: string) => {
  const stored = kvGet(key);
  return stored && isEncrypted(stored) ? decryptPassword(stored, key) : stored;
};

const initial = config.mailbox;
afterEach(() => {
  config.mailbox = initial;
  kvDelete("gmail.address");
});

describe("applicationMailbox", () => {
  it("is the connected Gmail address", () => {
    config.mailbox = "owner@example.com";
    kvSet("gmail.address", "connected@example.com");
    expect(applicationMailbox()).toBe("connected@example.com");
  });

  it("falls back to the configured mailbox before Gmail is connected", () => {
    config.mailbox = " owner@example.com ";
    expect(applicationMailbox()).toBe("owner@example.com");
  });

  it("is empty with neither", () => {
    config.mailbox = null;
    expect(applicationMailbox()).toBe("");
  });
});

describe("the Gmail sign-in", () => {
  const clientFile = join(PROFILE, "gmail-client.json");
  afterEach(() => {
    rmSync(clientFile, { force: true });
    kvDelete("gmail.oauth.state");
  });
  const started = () => {
    writeFileSync(clientFile, JSON.stringify({ installed: { client_id: "client-1", client_secret: "secret-1" } }));
    return new URL(authUrl()).searchParams.get("state") ?? "";
  };

  it("sends Google a fresh state each time", () => {
    const first = started();
    const second = started();
    expect(first).toMatch(/^[0-9a-f-]{36}$/);
    expect(second).not.toBe(first);
  });

  it("accepts only the state it last sent, once", () => {
    const state = started();
    expect(() => {
      checkOAuthState(state);
    }).not.toThrow();
    expect(() => {
      checkOAuthState(state);
    }).toThrow("not started from this app");
  });

  it("refuses a callback with another state, none, or one older than ten minutes", () => {
    started();
    expect(() => {
      checkOAuthState("not-the-state");
    }).toThrow("not started from this app");
    started();
    expect(() => {
      checkOAuthState(null);
    }).toThrow("not started from this app");
    const state = started();
    kvSet("gmail.oauth.state", JSON.stringify({ state, at: Date.now() - 11 * 60_000 }));
    expect(() => {
      checkOAuthState(state);
    }).toThrow("took longer than ten minutes");
  });

  it("refuses a code with the wrong state before it reaches Google", async () => {
    started();
    const fetched: string[] = [];
    const real = globalThis.fetch;
    globalThis.fetch = Object.assign(
      (input: string | URL | Request) => {
        fetched.push(input instanceof Request ? input.url : input.toString());
        return Promise.resolve(new Response("{}"));
      },
      { preconnect: real.preconnect },
    );
    let refused = "";
    try {
      await exchangeCode("attacker-code", "forged");
    } catch (err) {
      refused = err instanceof Error ? err.message : "";
    } finally {
      globalThis.fetch = real;
    }
    expect(refused).toContain("not started from this app");
    expect(fetched).toEqual([]);
    expect(kvGet("gmail.refresh")).toBeNull();
  });
});

describe("reconnecting Gmail", () => {
  const clientFile = join(PROFILE, "gmail-client.json");
  const oldAccess = JSON.stringify({ token: "old-access", exp: Date.now() + 3_600_000 });
  const real = globalThis.fetch;
  afterEach(() => {
    globalThis.fetch = real;
    rmSync(clientFile, { force: true });
    for (const key of ["gmail.oauth.state", "gmail.refresh", "gmail.access"]) kvDelete(key);
  });
  const connected = () => {
    config.mailbox = "owner@example.com";
    kvSet("gmail.refresh", "old-refresh");
    kvSet("gmail.access", oldAccess);
    kvSet("gmail.address", "owner@example.com");
    writeFileSync(clientFile, JSON.stringify({ installed: { client_id: "client-1", client_secret: "secret-1" } }));
    return new URL(authUrl()).searchParams.get("state") ?? "";
  };
  const google = (profile: () => Response) => {
    const tokens: (string | null)[] = [];
    globalThis.fetch = Object.assign(
      (input: string | URL | Request, init?: RequestInit) => {
        const url = input instanceof Request ? input.url : input.toString();
        if (url.startsWith("https://oauth2.googleapis.com/token"))
          return Promise.resolve(Response.json({ access_token: "new-access", expires_in: 3600, refresh_token: "new-refresh" }));
        tokens.push(new Headers(init?.headers).get("authorization"));
        return Promise.resolve(profile());
      },
      { preconnect: real.preconnect },
    );
    return tokens;
  };
  const reconnect = async (state: string) => {
    try {
      await exchangeCode("code-1", state);
      return "";
    } catch (err) {
      return err instanceof Error ? err.message : String(err);
    }
  };
  const unchanged = () => {
    expect(kvGet("gmail.refresh")).toBe("old-refresh");
    expect(kvGet("gmail.access")).toBe(oldAccess);
    expect(kvGet("gmail.address")).toBe("owner@example.com");
  };

  // An out-of-office answer comes back in the thread, or titled Re:, like a reply; only its headers tell.
  it("asks Gmail for the auto-reply headers and flags auto-replies in a search", async () => {
    connected();
    const headers: Record<string, { name: string; value: string }[]> = {
      human: [],
      submitted: [{ name: "Auto-Submitted", value: "Auto-Replied" }],
      notAuto: [{ name: "Auto-Submitted", value: "no" }],
      precedence: [{ name: "Precedence", value: "auto_reply" }],
      bulk: [{ name: "precedence", value: "Bulk" }],
      list: [{ name: "Precedence", value: "list" }],
      xAutoreply: [{ name: "X-Autoreply", value: "yes" }],
      xAutorespond: [{ name: "X-Autorespond", value: "Out of office" }],
      noComment: [{ name: "Auto-Submitted", value: " No (human reply)" }],
      noBulk: [
        { name: "Auto-Submitted", value: "no" },
        { name: "Precedence", value: "bulk" },
      ],
      generated: [{ name: "Auto-Submitted", value: "auto-generated; type=notice" }],
      notified: [{ name: "Auto-Submitted", value: "auto-notified(by server)" }],
    };
    const urls: string[] = [];
    globalThis.fetch = Object.assign(
      (input: string | URL | Request) => {
        const url = input instanceof Request ? input.url : input.toString();
        urls.push(url);
        if (url.includes("/messages?")) return Promise.resolve(Response.json({ messages: Object.keys(headers).map(id => ({ id })) }));
        const id = /\/messages\/([^?]+)\?/.exec(url)?.[1] ?? "";
        return Promise.resolve(Response.json({ id, threadId: "t1", payload: { headers: [{ name: "Subject", value: "Re: Hi" }, ...(headers[id] ?? [])] } }));
      },
      { preconnect: real.preconnect },
    );
    const { messages } = await searchPage("from:sam@example.com", 25);
    expect(Object.fromEntries(messages.map(m => [m.id, m.autoReply]))).toEqual({
      human: false,
      submitted: true,
      notAuto: false,
      precedence: true,
      bulk: true,
      list: false,
      xAutoreply: true,
      xAutorespond: true,
      noComment: false,
      noBulk: false,
      generated: true,
      notified: true,
    });
    const asked = new URL(urls.find(u => u.includes("/messages/human?")) ?? "").searchParams.getAll("metadataHeaders");
    expect(["From", "Subject", "Date", "Auto-Submitted", "X-Autoreply", "X-Autorespond", "Precedence"].filter(h => !asked.includes(h))).toEqual([]);
  });

  it("keeps the working connection when the new sign-in is another mailbox", async () => {
    const state = connected();
    const tokens = google(() => Response.json({ emailAddress: "other@example.com" }));
    expect(await reconnect(state)).toContain("Signed in as other@example.com");
    expect(tokens).toEqual(["Bearer new-access"]);
    unchanged();
  });

  it("keeps the working connection when the profile lookup fails", async () => {
    const state = connected();
    google(() => Response.json({ error: { message: "backend error" } }, { status: 500 }));
    expect(await reconnect(state)).toContain("Gmail API 500");
    unchanged();
  });

  it("stores the new tokens and address together once the mailbox matches", async () => {
    const state = connected();
    const tokens = google(() => Response.json({ emailAddress: "Owner@example.com" }));
    expect(await reconnect(state)).toBe("");
    expect(tokens).toEqual(["Bearer new-access"]);
    expect(token("gmail.refresh")).toBe("new-refresh");
    expect((JSON.parse(token("gmail.access") ?? "null") as { token: string }).token).toBe("new-access");
    expect(kvGet("gmail.refresh")).toStartWith("enc1:");
    expect(kvGet("gmail.access")).toStartWith("enc1:");
    expect(kvGet("gmail.address")).toBe("Owner@example.com");
  });

  // A read that began refreshing the old mailbox's token before the reconnect must not store or use it after.
  it("never lets a refresh of the old token overwrite the reconnected one", async () => {
    const state = connected();
    kvSet("gmail.access", JSON.stringify({ token: "old-access", exp: Date.now() - 1000 }));
    let release = () => {};
    const held = new Promise<void>(resolve => (release = resolve));
    const tokens: (string | null)[] = [];
    globalThis.fetch = Object.assign(
      async (input: string | URL | Request, init?: RequestInit) => {
        const url = input instanceof Request ? input.url : input.toString();
        if (url.startsWith("https://oauth2.googleapis.com/token")) {
          const form = init?.body as URLSearchParams;
          if (form.get("refresh_token") === "old-refresh") {
            await held;
            return Response.json({ access_token: "stale-access", expires_in: 3600 });
          }
          return Response.json({ access_token: "new-access", expires_in: 3600, refresh_token: "new-refresh" });
        }
        tokens.push(new Headers(init?.headers).get("authorization"));
        return url.endsWith("/profile") ? Response.json({ emailAddress: "owner@example.com" }) : Response.json({ messages: [] });
      },
      { preconnect: real.preconnect },
    );
    const reading = search("from:someone");
    expect(await reconnect(state)).toBe("");
    release();
    await reading;
    expect((JSON.parse(token("gmail.access") ?? "null") as { token: string }).token).toBe("new-access");
    expect(tokens).toEqual(["Bearer new-access", "Bearer new-access"]);
  });

  // Tokens saved in the clear by an earlier version still work, and are encrypted in place once read.
  it("encrypts plain tokens in place when they are read", async () => {
    connected();
    google(() => Response.json({ messages: [] }));
    expect(gmailStatus()).toEqual({ connected: true, address: "owner@example.com" });
    await search("from:someone");
    expect(kvGet("gmail.refresh")).toStartWith("enc1:");
    expect(kvGet("gmail.access")).toStartWith("enc1:");
    expect(token("gmail.refresh")).toBe("old-refresh");
    expect(token("gmail.access")).toBe(oldAccess);
  });

  // The first read after the upgrade encrypts the plain tokens; when the key cannot be read just then (a key
  // file that will not open, DPAPI failing), the plain tokens still work and are encrypted on a later read.
  it("keeps using plain tokens, and shows Gmail connected, while the key cannot be read to encrypt them", async () => {
    connected();
    const tokens = google(() => Response.json({ messages: [] }));
    const key = process.env["AUTO_APPLY_SECRET_KEY"];
    process.env["AUTO_APPLY_SECRET_KEY"] = "not-a-key";
    try {
      expect(gmailStatus()).toEqual({ connected: true, address: "owner@example.com" });
      await search("from:someone");
      expect(tokens).toEqual(["Bearer old-access"]);
      expect(kvGet("gmail.refresh")).toBe("old-refresh");
      expect(kvGet("gmail.access")).toBe(oldAccess);
    } finally {
      process.env["AUTO_APPLY_SECRET_KEY"] = key;
    }
    expect(gmailStatus()).toEqual({ connected: true, address: "owner@example.com" });
    expect(kvGet("gmail.refresh")).toStartWith("enc1:");
    expect(token("gmail.refresh")).toBe("old-refresh");
  });

  // The access token is only a cache: one the key cannot open, or a damaged one, gives way to a new one
  // fetched with the refresh token.
  it("gets a new access token with the refresh token when the cached one cannot be read", async () => {
    connected();
    const tokens = google(() => Response.json({ messages: [] }));
    for (const unreadable of [encryptPassword(oldAccess, randomBytes(32)), "enc1:damaged", "{damaged"]) {
      kvSet("gmail.access", unreadable);
      await search("from:someone");
      expect((JSON.parse(token("gmail.access") ?? "null") as { token: string }).token).toBe("new-access");
      expect(kvGet("gmail.access")).toStartWith("enc1:");
    }
    expect(tokens).toEqual(["Bearer new-access", "Bearer new-access", "Bearer new-access"]);
    expect(token("gmail.refresh")).toBe("old-refresh");
  });

  // A new access token that cannot be stored encrypted just now is used without being cached: the plain refresh
  // token keeps working, and nothing new is written in the clear.
  it("uses a new access token without caching it while the key cannot be read", async () => {
    connected();
    const expired = JSON.stringify({ token: "old-access", exp: Date.now() - 1000 });
    kvSet("gmail.access", expired);
    const tokens = google(() => Response.json({ messages: [] }));
    const key = process.env["AUTO_APPLY_SECRET_KEY"];
    process.env["AUTO_APPLY_SECRET_KEY"] = "not-a-key";
    try {
      await search("from:someone");
      expect(tokens).toEqual(["Bearer new-access"]);
      expect(kvGet("gmail.refresh")).toBe("old-refresh");
      expect(kvGet("gmail.access")).toBe(expired);
    } finally {
      process.env["AUTO_APPLY_SECRET_KEY"] = key;
    }
  });

  // While the key stays unreadable, the new access token is kept in memory only, so each call does not refresh
  // again; it lasts until a minute before it expires, and gives way when the refresh token changes or goes.
  it("keeps a new access token it cannot store in memory until it expires, and only for its refresh token", async () => {
    connected();
    kvSet("gmail.refresh", "memory-refresh");
    const stale = JSON.stringify({ token: "stale-access", exp: Date.now() - 1000 });
    kvSet("gmail.access", stale);
    let refreshes = 0;
    const bearers: (string | null)[] = [];
    globalThis.fetch = Object.assign(
      (input: string | URL | Request, init?: RequestInit) => {
        const url = input instanceof Request ? input.url : input.toString();
        if (url.startsWith("https://oauth2.googleapis.com/token"))
          return Promise.resolve(Response.json({ access_token: `access-${++refreshes}`, expires_in: 3600 }));
        bearers.push(new Headers(init?.headers).get("authorization"));
        return Promise.resolve(Response.json({ messages: [] }));
      },
      { preconnect: real.preconnect },
    );
    const key = process.env["AUTO_APPLY_SECRET_KEY"];
    const now = Date.now;
    let clock = now();
    Date.now = () => clock;
    process.env["AUTO_APPLY_SECRET_KEY"] = "not-a-key";
    try {
      await search("from:someone");
      await search("from:someone");
      expect(bearers).toEqual(["Bearer access-1", "Bearer access-1"]);
      expect(kvGet("gmail.access")).toBe(stale);
      // A minute before it expires, it is fetched again.
      clock += 3_540_000;
      await search("from:someone");
      expect(bearers.at(-1)).toBe("Bearer access-2");
      // Another refresh token (a reconnect) does not use the one kept for the old token.
      kvSet("gmail.refresh", "memory-refresh-2");
      await search("from:someone");
      expect(bearers.at(-1)).toBe("Bearer access-3");
      // With the refresh token gone, Gmail is not connected, whatever is kept in memory.
      kvDelete("gmail.refresh");
      await rejects(search("from:someone"), /not connected/);
      expect(refreshes).toBe(3);
      expect(kvGet("gmail.access")).toBe(stale);
    } finally {
      Date.now = now;
      process.env["AUTO_APPLY_SECRET_KEY"] = key;
    }
  });

  // Google not answering a refresh must not hold the caller (an outreach send's claim) forever: the request
  // gives up after 30 seconds like a failed refresh, and nothing stored changes.
  it("gives up on a token refresh Google never answers after 30 seconds, leaving the stored tokens as they were", async () => {
    connected();
    const stale = JSON.stringify({ token: "stale-access", exp: Date.now() - 1000 });
    kvSet("gmail.access", stale);
    const timers: { ms: number; fire: () => void }[] = [];
    const timeout = spyOn(AbortSignal, "timeout").mockImplementation((ms: number) => {
      const c = new AbortController();
      timers.push({
        ms,
        fire: () => {
          c.abort(new DOMException("The operation timed out.", "TimeoutError"));
        },
      });
      return c.signal;
    });
    globalThis.fetch = Object.assign(
      (input: string | URL | Request, init?: RequestInit) => {
        const url = input instanceof Request ? input.url : input.toString();
        if (!url.startsWith("https://oauth2.googleapis.com/token")) return Promise.resolve(Response.json({ messages: [] }));
        const signal = init?.signal;
        if (!signal) return Promise.reject(new Error("token request without a timeout"));
        return new Promise<Response>((_, reject) => {
          signal.addEventListener("abort", () => {
            reject(signal.reason as Error);
          });
        });
      },
      { preconnect: real.preconnect },
    );
    try {
      const outcome = search("from:someone").then(
        () => "answered",
        (error: unknown) => (error instanceof Error ? error.message : String(error)),
      );
      for (let i = 0; i < 100 && !timers.length; i++) await Bun.sleep(1);
      expect(timers.map(t => t.ms)).toEqual([30_000]);
      timers[0]?.fire();
      expect(await outcome).toMatch(/timed out/);
      expect(token("gmail.refresh")).toBe("old-refresh");
      expect(token("gmail.access")).toBe(stale);
    } finally {
      timeout.mockRestore();
    }
  });

  // An outreach email that never got an access token was never handed to Gmail: it says it may be tried
  // again, unlike a send whose request went out.
  it("marks an outreach send that failed on its access token as not sent and safe to try again", async () => {
    connected();
    kvSet("gmail.access", JSON.stringify({ token: "stale-access", exp: Date.now() - 1000 }));
    const posted: string[] = [];
    let tokenFails = true;
    globalThis.fetch = Object.assign(
      (input: string | URL | Request) => {
        const url = input instanceof Request ? input.url : input.toString();
        if (url.startsWith("https://oauth2.googleapis.com/token"))
          return tokenFails
            ? Promise.resolve(Response.json({ error: "temporarily_unavailable" }, { status: 503 }))
            : Promise.resolve(Response.json({ access_token: "new-access", expires_in: 3600 }));
        if (url.endsWith("/profile")) return Promise.resolve(Response.json({ emailAddress: "owner@example.com" }));
        posted.push(url);
        return Promise.resolve(Response.json({ error: { message: "bad request" } }, { status: 400 }));
      },
      { preconnect: real.preconnect },
    );
    const outcome = async () => {
      try {
        await sendOutreach({ to: "sam@example.com", subject: "Hi", text: "Hello" });
        return null;
      } catch (error) {
        return error instanceof GmailSendError ? { ambiguous: error.ambiguous, retry: error.retry } : String(error);
      }
    };
    expect(await outcome()).toEqual({ ambiguous: false, retry: true });
    expect(posted).toEqual([]);
    tokenFails = false;
    expect(await outcome()).toEqual({ ambiguous: false, retry: false });
    expect(posted.length).toBe(1);
  });

  // Gmail answering `profile` to the mailbox check and `send` to the send; what the outreach send then says.
  const sending = async (profile: () => Response | Promise<Response>, send: () => Response) => {
    connected();
    kvSet("gmail.access", JSON.stringify({ token: "good-access", exp: Date.now() + 3_600_000 }));
    let sends = 0;
    globalThis.fetch = Object.assign(
      (input: string | URL | Request) => {
        const url = input instanceof Request ? input.url : input.toString();
        if (url.endsWith("/profile")) return Promise.resolve().then(profile);
        sends++;
        return Promise.resolve(send());
      },
      { preconnect: real.preconnect },
    );
    try {
      await sendOutreach({ to: "sam@example.com", subject: "Hi", text: "Hello" });
      return null;
    } catch (error) {
      return error instanceof GmailSendError ? { ambiguous: error.ambiguous, retry: error.retry, sends } : String(error);
    }
  };
  const owner = () => Response.json({ emailAddress: "owner@example.com" });
  const refusal = (status: number, reason: string) => () => Response.json({ error: { message: reason, errors: [{ reason }] } }, { status });

  it("tries an outreach send again later when the mailbox check failed", async () => {
    const never = refusal(400, "unused");
    for (const profile of [
      refusal(503, "backendError"),
      refusal(429, "rateLimitExceeded"),
      () => new Response("<html>Bad gateway</html>", { status: 502 }),
      () => Promise.reject(new Error("connection reset")),
    ])
      expect(await sending(profile, never)).toEqual({ ambiguous: false, retry: true, sends: 0 });
  });

  it("tries an outreach send again later when Gmail is over its limit, and never one it refused for good", async () => {
    for (const send of [refusal(429, "rateLimitExceeded"), refusal(403, "userRateLimitExceeded"), refusal(401, "authError")])
      expect(await sending(owner, send)).toEqual({ ambiguous: false, retry: true, sends: 1 });
    for (const send of [refusal(400, "invalidArgument"), refusal(403, "forbidden")])
      expect(await sending(owner, send)).toEqual({ ambiguous: false, retry: false, sends: 1 });
    expect(await sending(owner, refusal(503, "backendError"))).toEqual({ ambiguous: true, retry: false, sends: 1 });
  });

  it("reads what others wrote in a thread: not the mailbox's own mail or delivery notices, and none in one that is gone", async () => {
    connected();
    kvSet("gmail.access", JSON.stringify({ token: "good-access", exp: Date.now() + 3_600_000 }));
    const message = (id: string, from: string, labelIds: string[] = ["INBOX"]) => ({
      id,
      threadId: "t1",
      labelIds,
      internalDate: "1795000000000",
      payload: { headers: [{ name: "From", value: from }] },
    });
    google(() =>
      Response.json({
        messages: [
          message("m1", "Owner <owner@example.com>", ["SENT"]),
          message("m2", "Mail Delivery Subsystem <mailer-daemon@googlemail.com>"),
          message("m3", "Sam <sam@personal.example.com>"),
        ],
      }),
    );
    expect((await threadMail("t1")).map(m => [m.id, m.thread, m.receivedMs, m.autoReply])).toEqual([["m3", "t1", 1_795_000_000_000, false]]);
    google(refusal(404, "notFound"));
    expect(await threadMail("t1")).toEqual([]);
    google(refusal(503, "backendError"));
    await rejects(threadMail("t1"), /503/);
  });

  // A cached access token the key cannot open, beside a plain refresh token: Gmail shows connected, and the
  // request gets a new access token instead of failing on the old one.
  it("recovers with a plain refresh token when the cached access token needs another key", async () => {
    connected();
    kvSet("gmail.access", encryptPassword(oldAccess, randomBytes(32)));
    const tokens = google(() => Response.json({ messages: [] }));
    expect(gmailStatus()).toEqual({ connected: true, address: "owner@example.com" });
    await search("from:someone");
    expect(tokens).toEqual(["Bearer new-access"]);
    expect(token("gmail.refresh")).toBe("old-refresh");
    expect((JSON.parse(token("gmail.access") ?? "null") as { token: string }).token).toBe("new-access");
  });
});
