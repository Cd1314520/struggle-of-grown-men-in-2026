// A stdio MCP server that gives any Codex session account tools for Chris's RESEARCH accounts on
// Instagram, Reddit and X only: get_account, reset_password, password_reset_done (src/accounts.ts)
// and gmail_search, gmail_read (src/worker-tools.ts). The logins live in their own database,
// data/research-accounts.db, never in the job `accounts` table, and any other domain is refused.
// stdout is the MCP channel, so nothing else writes to it, and passwords appear only in tool results.
// Nothing it imports opens the job database (data/app.db), so a newer one never stops it.
import { join } from "node:path";
import { createInterface } from "node:readline";
import { finishPasswordReset, researchAccountStore, resetPassword, resolveAccount } from "../src/accounts";
import { DATA } from "../src/config";
import { errorMessage } from "../src/errors";
import { arg, S, schema, type HostTool, type ToolArgs } from "../src/tool-schema";
import * as research from "./research-gmail";

// Chris's research mailbox (not the application mailbox); gmail_* read only this one.
let mailbox: string;
try {
  mailbox = research.researchMailbox();
} catch (error) {
  console.error(errorMessage(error));
  process.exit(1);
}
const store = researchAccountStore(join(DATA, "research-accounts.db"));
const SITES: Record<string, string> = {
  "instagram.com": "instagram.com",
  "reddit.com": "reddit.com",
  "x.com": "x.com",
  "twitter.com": "x.com",
  "facebook.com": "facebook.com",
};
const ruleOf = (args: ToolArgs) => {
  const min = arg.optInt(args, "password_min"),
    max = arg.optInt(args, "password_max");
  return { ...(min ? { min } : {}), ...(max ? { max } : {}) };
};
// One research account per site: www., m. and other subdomains map to the site, twitter.com to x.com.
const tenantOf = (args: ToolArgs) => {
  const raw = arg.str(args, "domain").trim().toLowerCase();
  let host: string;
  try {
    host = new URL(raw.includes("://") ? raw : `https://${raw}`).hostname;
  } catch {
    throw new Error(`invalid domain ${raw}`);
  }
  const site = SITES[host.split(".").slice(-2).join(".")];
  if (!site) throw new Error(`Research accounts exist only for instagram.com, reddit.com, x.com and facebook.com. Refused: ${host}`);
  return site;
};

const tools: Record<string, HostTool> = {
  get_account: {
    description:
      "Get the stored research-account login (email and password) for instagram.com, reddit.com, x.com (twitter.com = x.com) or facebook.com, or with register:true get credentials to sign up with: they become the stored login once the site confirms the sign-up and you call password_reset_done with the returned candidate. Use the exact site domain. Never invent a password yourself.",
    parameters: schema(
      {
        domain: S.str("Site: instagram.com, reddit.com, x.com or facebook.com"),
        register: { type: "boolean", description: "Set true only if the site has no account for this email and you must sign up" },
        password_min: S.int("With register: the shortest password the sign-up form accepts, when it states one"),
        password_max: S.int("With register: the longest password the sign-up form accepts, when it states one"),
      },
      ["domain"],
    ),
    handler: args => resolveAccount(tenantOf(args), mailbox, args["register"] === true, ruleOf(args), store),
  },
  reset_password: {
    description:
      "Get a new password for the site's own password reset form, once its reset link or code has come by email. It is kept as a pending password; it becomes the login when you call password_reset_done with the candidate this returns.",
    parameters: schema(
      {
        domain: S.str("Site domain, exactly as for get_account"),
        password_min: S.int("The shortest password the reset form accepts, when it states one"),
        password_max: S.int("The longest password the reset form accepts, when it states one"),
        previous_rejected: { type: "boolean", description: "Set true only when the site rejected the previous pending password" },
        rejected_candidate: S.str("Required with previous_rejected: the candidate returned with the rejected password"),
      },
      ["domain"],
    ),
    handler: args => {
      const rejected = args["previous_rejected"] === true;
      return resetPassword(tenantOf(args), mailbox, ruleOf(args), store, rejected, rejected ? arg.str(args, "rejected_candidate") : undefined);
    },
  },
  password_reset_done: {
    description:
      "Save the pending password (from reset_password, or from get_account register:true) as the site's login, once the site confirms it. Pass the candidate that call returned: a password handed out later in another round is refused. Do not call it when the reset or sign-up failed.",
    parameters: schema({
      domain: S.str("Site domain, exactly as given to reset_password or get_account"),
      candidate: S.str("The `candidate` (or `pending_candidate`) returned with the password you used"),
    }),
    handler: args => {
      const domain = tenantOf(args);
      return (
        finishPasswordReset(domain, arg.str(args, "candidate"), mailbox, store) ??
        "ERROR: no pending password for this domain: call reset_password first, and enter its password in the site's reset form."
      );
    },
  },
  gmail_search: {
    description:
      "Search the RESEARCH mailbox (the one the Instagram/Reddit/X accounts use) with Gmail query syntax (e.g. 'from:instagram newer_than:1h'). Returns message summaries, and `next_page` when more match: call again with that `page`.",
    parameters: schema(
      { query: S.str("Gmail search query"), max: S.int("Max results per page (default 10, limit 25)"), page: S.str("`next_page` from the previous call") },
      ["query"],
    ),
    handler: async args => {
      const { messages, next } = await research.searchPage(arg.str(args, "query"), arg.optInt(args, "max") ?? 10, arg.optStr(args, "page"));
      return JSON.stringify({ messages, ...(next ? { next_page: next } : {}) }, null, 1);
    },
  },
  gmail_read: {
    description: "Read one message of the research mailbox in full (headers and body text, with link targets).",
    parameters: schema({ id: S.str("Message id from gmail_search") }),
    handler: async args => JSON.stringify(await research.read(arg.str(args, "id")), null, 1),
  },
};

interface Rpc {
  id?: string | number | null;
  method?: string;
  params?: { protocolVersion?: unknown; name?: unknown; arguments?: unknown };
}

async function answer(rpc: Rpc) {
  if (rpc.id === undefined || rpc.id === null) return null; // a notification
  const reply = (result: unknown) => ({ jsonrpc: "2.0", id: rpc.id, result });
  switch (rpc.method) {
    case "initialize":
      return reply({
        protocolVersion: typeof rpc.params?.protocolVersion === "string" ? rpc.params.protocolVersion : "2025-06-18",
        capabilities: { tools: {} },
        serverInfo: { name: "account-tools", version: "1" },
      });
    case "ping":
      return reply({});
    case "tools/list":
      return reply({ tools: Object.entries(tools).map(([name, t]) => ({ name, description: t.description, inputSchema: t.parameters })) });
    case "tools/call": {
      const name = typeof rpc.params?.name === "string" ? rpc.params.name : "";
      const args = rpc.params?.arguments && typeof rpc.params.arguments === "object" ? (rpc.params.arguments as ToolArgs) : {};
      let text: string;
      try {
        const tool = tools[name];
        if (!tool) throw new Error(`unknown tool ${name}`);
        text = await tool.handler(args);
      } catch (err) {
        text = `ERROR: ${errorMessage(err)}`;
      }
      return reply({ content: [{ type: "text", text }] });
    }
    default:
      return { jsonrpc: "2.0", id: rpc.id, error: { code: -32601, message: `method not found: ${rpc.method ?? "?"}` } };
  }
}

const lines = createInterface({ input: process.stdin });
let pending = Promise.resolve();
lines.on("line", line => {
  if (!line.trim()) return;
  pending = pending.then(async () => {
    let rpc: Rpc;
    try {
      rpc = JSON.parse(line) as Rpc;
    } catch {
      return;
    }
    const out = await answer(rpc);
    if (out) process.stdout.write(JSON.stringify(out) + "\n");
  });
});
lines.on("close", () => void pending.then(() => process.exit(0)));
