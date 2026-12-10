// Sign-in tools shared by the workers that use the candidate's accounts on an employer's sites (fill,
// questionnaire): look up or create the login for one site, and reset its password.
import { finishPasswordReset, normalizeTenantDomain, resetPassword, resolveAccount } from "./accounts";
import { db, logEvent } from "./db";
import { errorMessage } from "./errors";
import { arg, S, schema, type HostTool } from "./worker";

export const tenantOf = (domain: string): string | { error: string } => {
  try {
    return normalizeTenantDomain(domain);
  } catch (err) {
    return { error: JSON.stringify({ error: "invalid_domain", message: errorMessage(err) }) };
  }
};

export interface AccountToolsContext {
  jobId: number;
  mailbox: string;
  category: "fill" | "questionnaire";
  // URLs whose site may be signed in to: the application's own pages, never another employer's.
  ownUrls: () => Promise<string[]>;
  // A JSON error to return when register:true is forbidden now, else null.
  registerRefusal: () => string | null;
  // false once the worker no longer owns its work: get_account then throws.
  isLive: () => boolean;
}

export function accountTools(ctx: AccountToolsContext): { get_account: HostTool; reset_password: HostTool; password_reset_done: HostTool } {
  // The tenant key of `domain` when it is this application's own site (ctx.ownUrls says which), never another
  // employer's; else a JSON error to return. Throws once the worker no longer owns its work.
  const ownTenant = async (domain: string): Promise<{ tenant: string } | { error: string }> => {
    const tenant = tenantOf(domain);
    if (typeof tenant !== "string") return tenant;
    const own = await ctx.ownUrls();
    if (!ctx.isLive()) throw new Error(`stale ${ctx.category} worker`);
    if (!own.some(url => tenantOf(url) === tenant))
      return {
        error: JSON.stringify({
          error: "domain_mismatch",
          message: `${tenant} is not the site of this application: give the domain of the page this application's tab is on.`,
        }),
      };
    return { tenant };
  };
  return {
    get_account: {
      description:
        "Get the existing login, or with register:true credentials to sign up with. Those become the stored login once the site confirms the sign-up and you call password_reset_done with the returned candidate. A resumed application must use the same account.",
      parameters: schema(
        {
          domain: S.str("Site domain, e.g. acme.wd5.myworkdayjobs.com"),
          register: { type: "boolean", description: "Set true only if the site explicitly confirmed no existing account and registration is required" },
          password_min: S.int("With register: the shortest password the site's sign-up form accepts, when it states one"),
          password_max: S.int("With register: the longest password the site's sign-up form accepts, when it states one"),
        },
        ["domain"],
      ),
      handler: async args => {
        const domain = arg.str(args, "domain");
        const own = await ownTenant(domain);
        if ("error" in own) return own.error;
        const wantsRegister = args["register"] === true;
        const refusal = wantsRegister ? ctx.registerRefusal() : null;
        if (refusal) return refusal;
        const allowCreate = wantsRegister;
        const min = arg.optInt(args, "password_min"),
          max = arg.optInt(args, "password_max");
        return resolveAccount(domain, ctx.mailbox, allowCreate, { ...(min ? { min } : {}), ...(max ? { max } : {}) }, db);
      },
    },
    reset_password: {
      description:
        "Get a new password for this site's own password reset form, once its reset link or code has come by email. It is kept as a pending password; it becomes the login when you call password_reset_done with the candidate this returns.",
      parameters: schema(
        {
          domain: S.str("Site domain, exactly as for get_account"),
          password_min: S.int("The shortest password the reset form accepts, when it states one"),
          password_max: S.int("The longest password the reset form accepts, when it states one"),
          previous_rejected: {
            type: "boolean",
            description: "Set true only when the site rejected the password the last reset_password returned: a new one replaces it",
          },
        },
        ["domain"],
      ),
      handler: async args => {
        const min = arg.optInt(args, "password_min"),
          max = arg.optInt(args, "password_max");
        const own = await ownTenant(arg.str(args, "domain"));
        if ("error" in own) return own.error;
        const domain = own.tenant;
        const rule = { ...(min ? { min } : {}), ...(max ? { max } : {}) };
        const result = resetPassword(domain, ctx.mailbox, rule, db, args["previous_rejected"] === true);
        if (!(JSON.parse(result) as { error?: unknown }).error) logEvent("auto", `Password reset started for ${domain}`, ctx.jobId, ctx.category);
        return result;
      },
    },
    password_reset_done: {
      description:
        "Save the pending password (from reset_password, or from get_account register:true) as this site's login, once the site confirms it (the reset or the sign-up succeeded, or signing in with it works). Pass the candidate returned with that password: one handed out later in another round is refused. Do not call it when the reset or sign-up failed.",
      parameters: schema({
        domain: S.str("Site domain, exactly as given to reset_password or get_account"),
        candidate: S.str("The `candidate` (or `pending_candidate`) returned with the password you used"),
      }),
      handler: async args => {
        const own = await ownTenant(arg.str(args, "domain"));
        if ("error" in own) return own.error;
        const domain = own.tenant;
        let saved: string | null;
        try {
          saved = finishPasswordReset(domain, arg.str(args, "candidate"), ctx.mailbox, db);
        } catch (err) {
          saved = JSON.stringify({ saved: false, error: "save_failed", message: errorMessage(err) });
        }
        if (!saved) return "ERROR: no pending password for this domain: call reset_password first, and enter its password in the site's reset form.";
        const result = JSON.parse(saved) as { saved?: unknown; error?: unknown };
        if (result.saved !== true) {
          logEvent("error", `Password reset not saved for ${domain}: ${saved}`, ctx.jobId, ctx.category);
          // Another round's candidate, or one handed out for another ctx.mailbox: its own message says what to do,
          // and retrying it cannot help.
          if (result.error === "candidate_mismatch" || result.error === "email_mismatch") return saved;
          // The site may already have the new password: it stays pending, so the save can be tried again.
          return `ERROR: the new password was not saved: ${saved}. It is kept as pending: call password_reset_done again to retry.`;
        }
        logEvent("auto", `Password reset saved for ${domain}`, ctx.jobId, ctx.category);
        return saved;
      },
    },
  };
}
