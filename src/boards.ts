import { fetchCompany, htmlToText, posted, type Ats, type Company, type Posting } from "./ats";
import { config } from "./config";
import { companyKey, findTwin, knownUrl, kvGet, kvSet, logEvent, sameText, type Job } from "./db";
import { errorMessage } from "./errors";
import { placeOf } from "./location";

export interface Boards {
  location: string;
  distance: number;
  queries: string[];
  initialHours?: number;
  linkedin?: { minutes: number; pages: number };
  indeed?: { minutes: number };
}
const BOARDS = ["linkedin", "indeed"] as const;
type Board = (typeof BOARDS)[number];

export const isBoardUrl = (url: string) => /^https?:\/\/([\w-]+\.)*(linkedin|indeed)\.com\//i.test(url);

const NO_EMPLOYER =
  /^(jobs via |lensa$|jobot|jobgether|talentify|dice$|cybercoders|actalent|teksystems|robert half|insight global|randstad|motion recruitment|hiremefast|get\.?it )/i;

const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));
const pause = () => sleep(6000 + Math.random() * 9000);
const BLOCK_HOURS = 6;
class Blocked extends Error {}

function windowHours(board: Board, b: Boards) {
  const last = Date.parse(kvGet(`last.board.${board}.ok`) ?? "");
  const initial = b.initialHours ?? 72;
  return Number.isNaN(last) ? initial : Math.min(initial, Math.ceil((Date.now() - last) / 3600_000) + 1);
}

const BROWSER = {
  accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
  "accept-language": "en-US,en;q=0.9",
  "user-agent": "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36",
};
const text = (html: string | undefined) =>
  htmlToText(html ?? "")
    .replace(/\s+/g, " ")
    .trim();

const LINKEDIN_PAGE = 10;
// The readers add to `out` as they go, so a block part way leaves what was read before it.
async function linkedin(b: Boards, out: Posting[]) {
  const seen = new Set<string>();
  const hours = windowHours("linkedin", b);
  const pages = b.linkedin?.pages ?? 2;
  let requests = 0;
  for (const keywords of b.queries) {
    for (let page = 0; page < pages; page++) {
      if (requests++) await pause();
      const params = new URLSearchParams({
        keywords,
        location: b.location,
        distance: String(b.distance),
        f_TPR: `r${hours * 3600}`,
        sortBy: "DD",
        start: String(page * LINKEDIN_PAGE),
      });
      const res = await fetch(`https://www.linkedin.com/jobs-guest/jobs/api/seeMoreJobPostings/search?${params.toString()}`, {
        headers: BROWSER,
        redirect: "manual",
        signal: AbortSignal.timeout(30_000),
      });
      if (res.status !== 200) throw new Blocked(`search answered ${res.status}`);
      const html = await res.text();
      const cards = html.split(/<li>/).slice(1);
      if (!cards.length) {
        if (html.replace(/<!--.*?-->|<!DOCTYPE html>/gs, "").trim()) throw new Blocked("search returned a page with no postings");
        break;
      }
      let fresh = 0;
      for (const card of cards) {
        const id = /jobPosting:(\d+)/.exec(card)?.[1];
        const title = text(/base-search-card__title[^>]*>([\s\S]*?)<\/h3>/.exec(card)?.[1]);
        const company = text(/base-search-card__subtitle[^>]*>([\s\S]*?)<\/h4>/.exec(card)?.[1]);
        if (!id || !title || !company) continue;
        const url = `https://www.linkedin.com/jobs/view/${id}`;
        if (knownUrl(url) || NO_EMPLOYER.test(company)) continue;
        // New to the app counts for this query even when an earlier query already took it this run.
        fresh++;
        if (seen.has(id)) continue;
        seen.add(id);
        out.push({
          url,
          source: "linkedin",
          company,
          title,
          location: text(/job-search-card__location[^>]*>([\s\S]*?)<\/span>/.exec(card)?.[1]) || null,
          description: null,
          posted: posted(/<time[^>]*datetime="([^"]+)"/.exec(card)?.[1]),
        });
      }
      if (!fresh || cards.length < LINKEDIN_PAGE) break;
    }
  }
}

export async function linkedinDescription(url: string): Promise<string | null> {
  const id = /linkedin\.com\/jobs\/view\/(?:[^/?]*-)?(\d+)/.exec(url)?.[1];
  if (!id) return null;
  try {
    const res = await fetch(`https://www.linkedin.com/jobs-guest/jobs/api/jobPosting/${id}`, {
      headers: BROWSER,
      redirect: "manual",
      signal: AbortSignal.timeout(30_000),
    });
    if (res.status !== 200) return null;
    const body = /show-more-less-html__markup[^>]*>([\s\S]*?)<\/div>/.exec(await res.text())?.[1];
    return body ? htmlToText(body) || null : null;
  } catch {
    return null;
  }
}

const INDEED_HEADERS = {
  "content-type": "application/json",
  accept: "application/json",
  "accept-language": "en-US,en;q=0.9",
  "indeed-api-key": "161092c2017b5bbab13edb12461a62d5a833871e7cad6d9d475304573de67ac8",
  "user-agent": "Mozilla/5.0 (iPhone; CPU iPhone OS 16_6_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148 Indeed App 193.1",
  "indeed-app-info": "appv=193.1; appid=com.indeed.jobsearch; osv=16.6.1; os=ios; dtype=phone",
  "indeed-co": "US",
  "indeed-locale": "en-US",
};
interface IndeedJob {
  key?: string;
  title?: string;
  sourceEmployerName?: string | null;
  description?: { html?: string | null } | null;
  location?: { admin1Code?: string | null; city?: string | null } | null;
  employer?: { name?: string | null } | null;
  recruit?: { viewJobUrl?: string | null } | null;
}
interface IndeedResponse {
  data?: { jobSearch?: { results?: { job?: IndeedJob | null }[] | null } | null } | null;
  errors?: unknown;
}
async function indeed(b: Boards, out: Posting[]) {
  const seen = new Set<string>();
  const hours = windowHours("indeed", b);
  let requests = 0;
  for (const what of b.queries) {
    if (requests++) await pause();
    const query = `query { jobSearch(what: ${JSON.stringify(what)} location: {where: ${JSON.stringify(b.location)}, radius: ${b.distance}, radiusUnit: MILES} limit: 100 sort: DATE filters: [{ date: { field: "dateOnIndeed", start: "${hours}h" } }]) { results { job { key title sourceEmployerName description { html } location { admin1Code city } employer { name } recruit { viewJobUrl } } } } }`;
    const res = await fetch("https://apis.indeed.com/graphql", {
      method: "POST",
      headers: INDEED_HEADERS,
      body: JSON.stringify({ query }),
      signal: AbortSignal.timeout(30_000),
    });
    if (res.status !== 200) throw new Blocked(`search answered ${res.status}`);
    const data = (await res.json()) as IndeedResponse | null;
    if (!data?.data?.jobSearch) throw new Blocked(`search failed: ${JSON.stringify(data?.errors ?? data).slice(0, 200)}`);
    for (const { job: j } of data.data.jobSearch.results ?? []) {
      const company = (j?.employer?.name ?? j?.sourceEmployerName ?? "").trim();
      if (!j?.key || !j.title || !company || seen.has(j.key) || NO_EMPLOYER.test(company)) continue;
      seen.add(j.key);
      const direct = j.recruit?.viewJobUrl && !isBoardUrl(j.recruit.viewJobUrl) ? j.recruit.viewJobUrl : null;
      out.push({
        url: direct ?? `https://www.indeed.com/viewjob?jk=${j.key}`,
        source: "indeed",
        company,
        title: j.title,
        location: [j.location?.city, j.location?.admin1Code].filter(Boolean).join(", ") || null,
        description: j.description?.html ? htmlToText(j.description.html) : null,
      });
    }
  }
}

const readers: Record<Board, (b: Boards, out: Posting[]) => Promise<void>> = { linkedin, indeed };

export const boardNames = () => BOARDS.filter(n => Number(config.boards?.[n]?.minutes) > 0);
export const boardMinutes = (name: Board) => {
  const minutes = config.boards?.[name]?.minutes;
  if (minutes === undefined) throw new Error(`board "${name}" is not configured`);
  return minutes;
};

export async function fetchBoard(name: Board): Promise<Posting[]> {
  if (Date.now() < Date.parse(kvGet(`board.${name}.blockedUntil`) ?? "1970-01-01")) return [];
  const started = new Date().toISOString();
  const postings: Posting[] = [];
  try {
    if (!config.boards) throw new Error("no boards are configured");
    await readers[name](config.boards, postings);
    kvSet(`last.board.${name}.ok`, started);
  } catch (err) {
    let failure = err;
    if (err instanceof Blocked) {
      kvSet(`board.${name}.blockedUntil`, new Date(Date.now() + BLOCK_HOURS * 3600_000).toISOString());
      failure = new Error(`${err.message}; not asking again for ${BLOCK_HOURS}h`, { cause: err });
    }
    if (!postings.length) throw failure;
    logEvent("error", `feed ${name}: ${errorMessage(failure)} (keeping the ${postings.length} postings read before that)`);
  }
  return postings;
}

const PROBE: Ats[] = ["greenhouse", "lever", "ashby"];
const MISS_DAYS = 14;
const words = (s: string | null | undefined): string[] => (s ?? "").toLowerCase().match(/[a-z]{3,}/g) ?? [];
// Words of a location that name no one place.
const NO_PLACE = new Set([
  "united",
  "states",
  "usa",
  "remote",
  "hybrid",
  "onsite",
  "office",
  "greater",
  "metropolitan",
  "metro",
  "area",
  "bay",
  "new",
  "san",
  "city",
]);
// Whether a posting is in the job's city, when the job names one.
const sameCity = (job: string | null, posting: string | null) => {
  const city = words(job?.split(/[,|]/)[0]).filter(w => !NO_PLACE.has(w));
  const there = new Set(words(posting));
  return city.length > 0 && city.every(w => there.has(w));
};

// Looks for a job's posting on the boards its employer's name suggests. Another company may own that name
// there, so the title alone does not settle it: the texts must be one posting's, or, when they cannot be
// compared, the posting must be in the job's city. Offices often share one text, so among those the job's city
// comes first, then the US, and one abroad only for a job in that same city abroad: the job keeps its own
// location, so nothing later would notice the move. Anything less is left to the locate agent.
export async function probeEmployer(job: Job): Promise<{ company: Company; posting: Posting } | null> {
  const key = companyKey(job.company);
  if (Date.now() - Date.parse(kvGet(`locate.miss.${key}`) ?? "1970-01-01") < MISS_DAYS * 86400_000) return null;
  const hyphenated = job.company
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "");
  let boardFound = false;
  for (const slug of new Set([key, hyphenated])) {
    if (slug.length < 3) continue;
    for (const ats of PROBE) {
      const company: Company = { name: job.company, ats, slug };
      const postings = await fetchCompany(company).catch(() => []);
      if (!postings.length) continue;
      boardFound = true;
      const same = postings.filter(p => p.url && findTwin({ company: job.company, title: p.title, description: p.description }, [job]));
      const text = same.length ? (job.description ?? (await linkedinDescription(job.url))) : null;
      const matches = same
        .map(p => ({ p, text: sameText(p.description, text), city: sameCity(job.location, p.location), place: placeOf(p.location) }))
        .filter(m => m.place !== "abroad" || (m.city && placeOf(job.location) === "abroad"));
      const posting = (
        matches.find(m => m.text && m.city) ??
        matches.find(m => m.text && m.place === "us") ??
        matches.find(m => m.text) ??
        matches.find(m => m.text === null && m.city)
      )?.p;
      if (posting) return { company, posting };
    }
  }
  if (!boardFound) kvSet(`locate.miss.${key}`, new Date().toISOString());
  return null;
}
