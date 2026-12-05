// One-time sign-in for the research mailbox (read-only). Run: bun scripts/research-gmail-auth.ts
// Chris signs in to Google himself and clicks Allow; the password never passes through here.
// The Google client only allows the redirect http://localhost:8787/oauth/callback, which is the
// auto-apply app's port, so the browser lands on the app's error page. That is expected: copy the
// whole address from the address bar and paste it here. The app refuses that code (no matching state)
// without using it, and this script keeps only the token, in data/research-gmail-token.json.
import { randomUUID } from "node:crypto";
import { createInterface } from "node:readline/promises";
import { authUrl, RESEARCH_MAILBOX, storeCode } from "./research-gmail";

const state = randomUUID();
const url = authUrl(state);
console.log(
  `\n1. Open this link and sign in as ${RESEARCH_MAILBOX}, then click Allow (if Google warns the app is unverified: Advanced > Go to the app):\n\n${url}\n`,
);
console.log(
  "2. The page that opens afterwards shows an error. That is fine. Copy the full address from the address bar (starts with http://localhost:8787/oauth/callback?...) and paste it below.\n",
);
const rl = createInterface({ input: process.stdin, output: process.stdout });
const pasted = (await rl.question("Address: ")).trim();
rl.close();
const back = new URL(pasted);
if (back.searchParams.get("state") !== state) throw new Error("That address does not belong to this sign-in (state differs). Run the script again.");
const code = back.searchParams.get("code");
if (!code) throw new Error(`Google returned no code: ${back.searchParams.get("error") ?? "unknown error"}`);
console.log(`\nConnected: ${await storeCode(code)} (read-only). Token saved to data/research-gmail-token.json.`);
