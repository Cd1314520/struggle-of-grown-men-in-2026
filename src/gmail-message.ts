// Reading Gmail API messages: headers and body text. No imports, so the research mailbox tools
// (scripts/research-gmail.ts) use it without loading the app database that src/gmail.ts keeps tokens in.
export interface Part {
  mimeType?: string;
  body?: { data?: string };
  parts?: Part[];
  headers?: { name: string; value: string }[];
}

export const header = (msg: { payload?: { headers?: { name: string; value: string }[] } }, name: string) => {
  // RFC header names are case-insensitive; normalize both sides of the lookup.
  const normalizedName = name.toLowerCase();
  return msg.payload?.headers?.find(h => h.name.toLowerCase() === normalizedName)?.value ?? "";
};

const decode = (data: string) => Buffer.from(data, "base64url").toString("utf8");

export function bodyText(payload: Part | undefined): string {
  const plain: string[] = [];
  const html: string[] = [];
  const walk = (p: Part | undefined) => {
    if (!p) return;
    if (p.body?.data && p.mimeType === "text/plain") plain.push(decode(p.body.data));
    if (p.body?.data && p.mimeType === "text/html") html.push(decode(p.body.data));
    for (const part of p.parts ?? []) walk(part);
  };
  walk(payload);
  if (plain.join("").trim()) return plain.join("\n");
  // Keep link targets: verification mails often carry the code only in an href.
  return html
    .join("\n")
    .replace(/<style[\s\S]*?<\/style>/gi, "")
    .replace(/<a[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/gi, "$2 [$1]")
    .replace(/<\/(p|div|tr|li|h[1-6])>|<br\s*\/?>/gi, "\n")
    .replace(/<[^>]+>/g, "")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/\n\s*\n\s*\n+/g, "\n\n")
    .trim();
}
