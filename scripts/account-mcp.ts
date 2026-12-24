// A stdio MCP server that gives any Codex session account tools for Chris's own logins on any website:
// get_account, reset_password, password_reset_done (src/accounts.ts) and gmail_search, gmail_read
// (scripts/research-gmail.ts). Passwords are generated here and saved encrypted in their own database,
// data/research-accounts.db, never in the job `accounts` table. Domains are keyed by siteDomain
// (src/accounts.ts), with a label for a further account on the same site; job application portals are refused, since auto-apply keeps their logins in app.db.
// scripts/show-account.ts lists the saved sites and copies a password to the clipboard for Chris.
// stdout is the MCP channel, so nothing else writes to it, and passwords appear only in tool results.
// Nothing it imports opens the job database (data/app.db), so a newer one never stops it.
import { join } from "node:path";
import { createInterface } from "node:readline";
import {
  accountKey,
  accountMailbox,
  finishPasswordReset,
  researchAccountStore,
  resetPassword,
  resolveAccount,
  siteDomain,
  withOtherAccounts,
  withSimilar,
} from "../src/accounts";
import { DATA } from "../src/config";
import { errorMessage } from "../src/errors";
import { arg, S, schema, type HostTool, type ToolArgs } from "../src/tool-schema";
import * as research from "./research-gmail";

// Chris's research mailbox (not the application mailbox): every login here uses it (a labelled account its
// plus-address) unless it was registered with an `email` of its own, and gmail_* read only this one.
let mailbox: string;
try {
  mailbox = research.researchMailbox();
} catch (error) {
  console.error(errorMessage(error));
  process.exit(1);
}
const store = researchAccountStore(join(DATA, "research-accounts.db"));
const ruleOf = (args: ToolArgs) => {
  const min = arg.optInt(args, "password_min"),
    max = arg.optInt(args, "password_max");
  return { ...(min ? { min } : {}), ...(max ? { max } : {}) };
};
// One account per site (siteDomain) and label: job application portals are refused. Only a call without the
// `account` key means the main login: a null label is a bad label, not optStr's "left out".
const accountOf = (args: ToolArgs) => {
  const site = siteDomain(arg.str(args, "domain")),
    account = "account" in args ? arg.str(args, "account") : undefined;
  return { site, account, key: accountKey(site, account) };
};

// Runs `work` as one write transaction: another session's server must not register, reset or save a login
// between the read of its email (accountMailbox) and the write that relies on it.
const atomically = <T>(work: () => T): T => store.transaction(work).immediate();
// A failed call to the client: an ERROR text, or a JSON answer with an `error` (nothing handed out or saved).
// A lookup that finds no login is an ordinary answer.
const isFailure = (text: string) => {
  if (text.startsWith("ERROR:")) return true;
  try {
    const { error } = JSON.parse(text) as { error?: unknown };
    return error !== undefined && error !== "no_account_found";
  } catch {
    return false;
  }
};

const tools: Record<string, HostTool> = {
  get_account: {
    description:
      "Get Chris's stored login (email and password) for any website, or with register:true get credentials to sign up with: they become the stored login once the site confirms the sign-up and you call password_reset_done with the returned candidate. One account per site unless you pass `account`, a label for a further account there: never invent a label to dodge an existing account, and reuse a label that already exists (`other_accounts` lists a site's labels when you leave `account` out). A labelled account is separate from the site's other logins and signs up with the mailbox's plus-address (local+label@domain, the returned email); its mail lands in the same inbox, and gmail_search `to:local+label@domain` finds its codes. Pass `email` with register:true only when the sign-up must use another mailbox Chris owns (the site treats plus-addresses as one account, say): the login keeps that address from then on, and its mail does NOT reach gmail_search. For the domain, www. is dropped, and instagram.com, reddit.com, x.com (twitter.com = x.com) and facebook.com cover their subdomains. Job application portals (Greenhouse, Lever, Workday and the like) are refused: auto-apply manages those logins. When nothing is stored, `similar` lists saved domains that may be the same site: check, and use that domain instead of making a second account. Never invent a password yourself.",
    parameters: schema(
      {
        domain: S.str("The site's domain or a URL on it, e.g. canva.com"),
        account: S.str("Label of a further account on this site (1-24 characters: a-z, 0-9, '-'); leave it out for the site's main login"),
        register: { type: "boolean", description: "Set true only if the site has no account for this email and you must sign up" },
        email: S.str(
          "Only with register:true, for a login not stored or pending yet: the full address to sign up with instead of the research mailbox. Leave it out normally. An address other than the one a stored or pending login has is refused (email_mismatch)",
        ),
        password_min: S.int("With register: the shortest password the sign-up form accepts, when it states one"),
        password_max: S.int("With register: the longest password the sign-up form accepts, when it states one"),
      },
      ["domain"],
    ),
    handler: args => {
      const { site, account, key } = accountOf(args);
      const register = args["register"] === true;
      const custom = "email" in args ? arg.str(args, "email") : undefined;
      if (custom !== undefined && !register) throw new Error("email is only for register:true: leave it out to look up a login");
      return atomically(() => {
        const email = register ? accountMailbox(key, mailbox, store, custom) : mailbox; // a lookup needs no address
        const result = withSimilar(key, resolveAccount(site, email, register, ruleOf(args), store, account), store);
        return account === undefined ? withOtherAccounts(site, result, store) : result;
      });
    },
  },
  reset_password: {
    description:
      "Get a new password for the site's own password reset form, once its reset link or code has come by email. It is kept as a pending password; it becomes the login when you call password_reset_done with the candidate this returns.",
    parameters: schema(
      {
        domain: S.str("Site domain, exactly as for get_account"),
        account: S.str("The account label, exactly as for get_account; leave it out for the site's main login"),
        password_min: S.int("The shortest password the reset form accepts, when it states one"),
        password_max: S.int("The longest password the reset form accepts, when it states one"),
        previous_rejected: { type: "boolean", description: "Set true only when the site rejected the previous pending password" },
        rejected_candidate: S.str("Required with previous_rejected: the candidate returned with the rejected password"),
      },
      ["domain"],
    ),
    handler: args => {
      const rejected = args["previous_rejected"] === true;
      const { key } = accountOf(args);
      const candidate = rejected ? arg.str(args, "rejected_candidate") : undefined;
      return atomically(() => resetPassword(key, accountMailbox(key, mailbox, store), ruleOf(args), store, rejected, candidate));
    },
  },
  password_reset_done: {
    description:
      "Save the pending password (from reset_password, or from get_account register:true) as the site's login, once the site confirms it. Pass the candidate that call returned: a password handed out later in another round is refused. Do not call it when the reset or sign-up failed.",
    parameters: schema(
      {
        domain: S.str("Site domain, exactly as given to reset_password or get_account"),
        account: S.str("The account label, exactly as given to reset_password or get_account; leave it out for the site's main login"),
        candidate: S.str("The `candidate` (or `pending_candidate`) returned with the password you used"),
      },
      ["domain", "candidate"],
    ),
    handler: args => {
      const { account, key } = accountOf(args);
      return (
        atomically(() => finishPasswordReset(key, arg.str(args, "candidate"), accountMailbox(key, mailbox, store), store)) ??
        `ERROR: no pending password for this domain${account === undefined ? "" : " and account"}: call reset_password first, and enter its password in the site's reset form.`
      );
    },
  },
  gmail_search: {
    description:
      "Search the RESEARCH mailbox (the one the logins of these account tools use, except one registered with its own `email`) with Gmail query syntax (e.g. 'from:instagram newer_than:1h'; 'to:local+label@domain' for a labelled account's mail). Returns message summaries, and `next_page` when more match: call again with that `page`.",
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
      return reply({ content: [{ type: "text", text }], ...(isFailure(text) ? { isError: true } : {}) });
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
