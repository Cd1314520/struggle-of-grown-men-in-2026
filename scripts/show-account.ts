// Chris's own look at the logins scripts/account-mcp.ts saved (data/research-accounts.db).
//   bun scripts/show-account.ts                    lists each login with its email and state (saved / pending), no passwords
//   bun scripts/show-account.ts <domain> [label]   copies that login's password to the clipboard, never printing it
// The domain is keyed as the MCP server keys it (siteDomain). The database is opened read-only and never made.
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { accountKey, accountName, savedSites, siteDomain, storedPassword } from "../src/accounts";
import { DATA } from "../src/config";
import { errorMessage } from "../src/errors";
import { connectDatabase } from "../src/schema";

type Store = ReturnType<typeof connectDatabase>;

export interface ShowOptions {
  path: string;
  // The command that takes the password on stdin and puts it on the clipboard (Windows: clip.exe).
  clipboard: string[];
  out: (line: string) => void;
  err: (line: string) => void;
}

function list(store: Store, out: (line: string) => void): number {
  const sites = savedSites(store);
  if (!sites.length) {
    out("还没有保存任何登录。");
    return 0;
  }
  for (const site of sites) {
    const state = site.saved ? (site.pending ? "已保存（另有待确认的新密码）" : "已保存") : "待确认";
    out(`${accountName(accountKey(site.domain, site.account))}\t${site.email}\t${state}`);
  }
  return 0;
}

// Returns the exit code.
export function showAccount(args: string[], { path, clipboard, out, err }: ShowOptions): number {
  if (args.length > 2) {
    err("用法：bun scripts/show-account.ts [域名 [账号标签]]");
    return 2;
  }
  if (!existsSync(path)) {
    err(`还没有保存任何登录：${path} 不存在（account-mcp 第一次保存登录时才建立）。`);
    return 1;
  }
  let store: Store;
  try {
    store = connectDatabase(path, "readonly");
  } catch (error) {
    err(errorMessage(error));
    return 1;
  }
  try {
    const wanted = args[0];
    if (!wanted) return list(store, out);
    const key = accountKey(siteDomain(wanted), args[1]);
    const name = accountName(key);
    const found = storedPassword(key, store);
    if (!found) {
      err(`没有 ${name} 的登录。不带参数运行可以列出已保存的网站。`);
      return 1;
    }
    const [command = "", ...rest] = clipboard;
    const copied = spawnSync(command, rest, { input: found.password, stdio: ["pipe", "ignore", "ignore"] });
    if (copied.error || copied.status !== 0) {
      err(`复制失败（${command}：${copied.error ? errorMessage(copied.error) : `退出码 ${copied.status}`}），剪贴板里没有这个密码。`);
      return 1;
    }
    out(found.pending ? `已复制 ${name} 的密码（待确认：网站可能还没接受它）。` : `已复制 ${name} 的密码。`);
    return 0;
  } catch (error) {
    err(errorMessage(error));
    return 1;
  } finally {
    store.close();
  }
}

if (import.meta.main)
  process.exit(
    showAccount(process.argv.slice(2), {
      path: join(DATA, "research-accounts.db"),
      clipboard: ["clip.exe"],
      out: line => {
        console.log(line);
      },
      err: line => {
        console.error(line);
      },
    }),
  );
