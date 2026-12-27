// Calls to the server, and the queries that keep the page in step with it. Every query is refetched
// when the server says something changed (see useLiveUpdates), so nothing here polls.
import { keepPreviousData, QueryClient, useQuery } from "@tanstack/react-query";
import { useEffect } from "react";
import { toast } from "sonner";
import type {
  AtsReport,
  ActivityResult,
  AnswerResult,
  BlockersResult,
  DigestResult,
  JobDetail,
  ListResult,
  ListView,
  ModelsResult,
  ModelStage,
  ReferralImportResult,
  ReferralsState,
  ReferralStats,
  OutreachState,
  ResumeState,
  SettingsResult,
  SetupResult,
  Stats,
  Summary,
} from "../../src/api-types";
import type { DigestStatus } from "../../src/digest";
import type { QuestionGroup } from "../../src/questions";

// A refusal from the server, with its status and whatever else the body said (e.g. the job a posting matched).
export class ApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly body: unknown,
  ) {
    super(message);
  }
}

// `quiet`: the caller tells the user itself. `raw`: the body goes as it is (text, or a FormData of files).
const WRITE_TIMEOUT_MS = 60_000;
async function request<T>(path: string, send?: { method: string; body?: unknown; raw?: boolean; quiet?: boolean }): Promise<T> {
  const init: RequestInit | undefined = send && {
    method: send.method,
    ...(send.raw
      ? { body: send.body as NonNullable<RequestInit["body"]> }
      : { headers: { "content-type": "application/json" }, body: JSON.stringify(send.body ?? {}) }),
    // A change that gets no answer must not wait forever: the page keeps its buttons locked until it
    // returns, so later clicks did nothing at all. Uploads may take longer and are left to the browser.
    ...(send.raw ? {} : { signal: AbortSignal.timeout(WRITE_TIMEOUT_MS) }),
  };
  const lost = (err: unknown) => {
    if (send && !send.quiet)
      toast.error(
        err instanceof DOMException && err.name === "TimeoutError"
          ? "The app didn't answer in time. Reload to see whether it went through."
          : // The app may have taken the change and only its answer was lost.
            "Lost touch with the app. Reload to see whether it went through.",
      );
    throw err;
  };
  const res = await fetch(path, init).catch(lost);
  // The answer's body can be lost after its headers came: the change may have gone through all the same.
  const data: unknown = await (res.headers.get("content-type")?.includes("json") ? res.json() : res.text()).catch(lost);
  if (!res.ok) {
    const error = typeof data === "object" && data && "error" in data && typeof data.error === "string" ? data.error : "Request failed";
    if (send && !send.quiet) toast.error(error.charAt(0).toUpperCase() + error.slice(1));
    throw new ApiError(error, res.status, data);
  }
  return data as T;
}
const post = <T = { ok: true }>(path: string, body: unknown, quiet = false) => request<T>(path, { method: "POST", body, quiet });

// ---- reads

export interface ListParams {
  view: ListView;
  group?: string | null | undefined;
  q?: string | undefined;
  filters?: readonly string[] | undefined;
  sort?: string | null | undefined;
  offset?: number | undefined;
  limit?: number | undefined;
  focus?: number | null | undefined; // page to this job instead of `offset`; see ListResult.focusIndex
}
const listUrl = (p: ListParams) => {
  const s = new URLSearchParams({ view: p.view });
  if (p.group) s.set("group", p.group);
  if (p.q) s.set("q", p.q);
  for (const f of p.filters ?? []) s.append("filter", f);
  if (p.sort) s.set("sort", p.sort);
  if (p.offset) s.set("offset", String(p.offset));
  if (p.limit) s.set("limit", String(p.limit));
  if (p.focus) s.set("focus", String(p.focus));
  return `/api/jobs?${s.toString()}`;
};

export const api = {
  summary: () => request<Summary>("/api/summary"),
  stats: () => request<Stats>("/api/stats"),
  list: (p: ListParams) => request<ListResult>(listUrl(p)),
  job: (id: number) => request<JobDetail>(`/api/jobs/${id}`),
  ats: (id: number) => request<AtsReport>(`/api/jobs/${id}/ats`),
  questions: async () => (await request<{ groups: QuestionGroup[] }>("/api/questions")).groups,
  blockers: async () => (await request<BlockersResult>("/api/blockers")).blockers,
  activity: (p: { feed: "highlights" | "all"; kinds?: readonly string[]; before?: number | null; limit?: number }) => {
    const s = new URLSearchParams({ feed: p.feed });
    for (const k of p.kinds ?? []) s.append("kind", k);
    if (p.before) s.set("before", String(p.before));
    if (p.limit) s.set("limit", String(p.limit));
    return request<ActivityResult>(`/api/activity?${s.toString()}`);
  },
  profile: (file: string) => request<string>(`/api/profile/${file}`),
  digestStatus: () => request<DigestStatus>("/api/digest/status"),
  // `refresh`: look again past the server's cache (after installing a program or `omp login`).
  setup: (refresh = false) => request<SetupResult>(`/api/setup${refresh ? "?refresh" : ""}`),
  models: (refresh = false) => request<ModelsResult>(`/api/models${refresh ? "?refresh" : ""}`),
  resume: () => request<ResumeState>("/api/resume"),
  settings: () => request<SettingsResult>("/api/settings"),
  referrals: () => request<ReferralsState>("/api/referrals"),
  referralStats: () => request<ReferralStats>("/api/referrals/stats"),
  outreach: () => request<OutreachState>("/api/outreach"),

  // ---- writes. Each shows the server's refusal as a toast and rethrows it.
  jobAction: (id: number, body: { action: string; text?: string; gateId?: string | undefined; seen?: string }) =>
    post(`/api/jobs/${id}/action`, { text: "", ...body }),
  stepAction: (id: number, body: Record<string, unknown>) => post(`/api/jobs/${id}/steps`, body),
  refreshBrief: (id: number, step: number) => post(`/api/jobs/${id}/steps/${step}/brief`, {}),
  browserAction: (id: number, body: { action: "reserve" | "release"; gateId: string }) => post(`/api/jobs/${id}/browser`, body),
  recover: (id: number, gateId: string) => post(`/api/jobs/${id}/recover`, { gateId }),
  prepNote: (id: number) => post(`/api/jobs/${id}/prep-note`, {}),
  // Quiet: the caller shows a 409 as "already tracked" with a link rather than as an error.
  addPosting: (url: string) => post<{ id: number }>("/api/jobs", { url }, true),
  run: (what: "scan" | "track" | "discover" | "release_held" | "release_targets") => post("/api/run", { what }),
  answer: (gateId: string, answer: string, scope: "application" | "bank") =>
    post<AnswerResult>(`/api/questions/${encodeURIComponent(gateId)}/answer`, { answer, scope }),
  sendDigest: () => post<DigestResult>("/api/digest/send", {}),
  // `base`: the text the edit started from. The server refuses the save when the file has changed since.
  saveProfile: (file: string, text: string, base: string) => request<{ ok: true }>(`/api/profile/${file}`, { method: "PUT", body: { text, base } }),
  // `undefined` hands the setting back to config.yml's value.
  setSetting: (path: readonly string[], value: unknown) =>
    request<{ ok: true; restart: boolean }>("/api/settings", { method: "PUT", body: value === undefined ? { path, reset: true } : { path, value } }),
  setModel: (stage: ModelStage, model: string | null) => request<{ ok: true }>(`/api/models/${stage}`, { method: "PUT", body: { model } }),
  importResume: (files: readonly File[], note: string) => {
    const form = new FormData();
    for (const f of files) form.append("files", f);
    form.append("note", note);
    return request<{ ok: true }>("/api/resume/import", { method: "POST", body: form, raw: true });
  },
  reviseImport: (feedback: string) => post("/api/resume/import/revise", { feedback }),
  acceptImport: async (notes: boolean) => {
    const result = await post("/api/resume/import/accept", { notes });
    await queryClient.invalidateQueries({ queryKey: ["profile"] });
    return result;
  },
  discardImport: () => post("/api/resume/import/discard", {}),
  cancelImport: () => post("/api/resume/import/cancel", {}),
  exampleResume: () => post("/api/resume/example", {}),
  // Referral outreach: nothing here sends a message; the owner records what they sent.
  addContact: (body: Record<string, unknown>) => post<{ id: number }>("/api/referrals/contacts", body),
  changeContact: (id: number, body: Record<string, unknown>) => post(`/api/referrals/contacts/${id}`, body),
  checkReferralMail: () => post<{ checked: number; updates: number }>("/api/referrals/mail", {}),
  changeOutreachPerson: (id: number, body: Record<string, unknown>) => post(`/api/outreach/people/${id}`, body),
  dropOutreachLead: (id: number) => post(`/api/outreach/leads/${id}/drop`, {}),
  runOutreach: () => post("/api/outreach/run", {}),
  checkOutreachMail: () => post<{ checked: number; replied: number }>("/api/outreach/mail", {}),
  importLinkedInExport: (file: File) => {
    const form = new FormData();
    form.append("file", file);
    form.append("modified", String(file.lastModified));
    return request<ReferralImportResult>("/api/referrals/import", { method: "POST", body: form, raw: true });
  },
};

export const queryClient = new QueryClient({
  defaultOptions: { queries: { staleTime: 15_000, refetchOnWindowFocus: true, retry: 1 } },
});

// ---- query hooks. Keys start with what they read, so a change can invalidate a family at once.

export const useSummary = () => useQuery({ queryKey: ["summary"], queryFn: api.summary });
export const useStats = () => useQuery({ queryKey: ["stats"], queryFn: api.stats });
export function useJobList(p: ListParams) {
  const query = useQuery({ queryKey: ["jobs", p], queryFn: () => api.list(p), placeholderData: keepPreviousData });
  // The next page, fetched ahead, so Next (and J past the last row) turns the page at once.
  const d = query.isPlaceholderData ? undefined : query.data;
  const next = d && d.offset + d.limit < d.total ? JSON.stringify({ ...p, focus: undefined, offset: d.offset + d.limit }) : null;
  useEffect(() => {
    if (!next) return;
    const params = JSON.parse(next) as ListParams;
    queryClient.query({ queryKey: ["jobs", params], queryFn: () => api.list(params) }).catch(() => undefined); // the page shows its own error if it is opened
  }, [next]);
  return query;
}
export const useJob = (id: number | null) => useQuery({ queryKey: ["job", id], queryFn: () => api.job(id ?? 0), enabled: id !== null });
export const useAtsReport = (id: number, version: string, enabled: boolean) =>
  useQuery({ queryKey: ["ats", id, version], queryFn: () => api.ats(id), enabled, staleTime: Infinity, retry: false });
// The jobs either side of the open one, fetched ahead so J/K shows the next job at once rather than a skeleton.
export const prefetchJobs = (ids: readonly (number | undefined)[]) => {
  for (const id of ids) if (id !== undefined) queryClient.query({ queryKey: ["job", id], queryFn: () => api.job(id) }).catch(() => undefined); // the open job shows its own error
};
export const useSetup = () => useQuery({ queryKey: ["setup"], queryFn: () => api.setup() });
export const useSettings = () => useQuery({ queryKey: ["settings"], queryFn: api.settings });
export const useModels = () => useQuery({ queryKey: ["models"], queryFn: () => api.models() });
export const useResume = () => useQuery({ queryKey: ["resume"], queryFn: api.resume });
export const useReferrals = () => useQuery({ queryKey: ["referrals"], queryFn: api.referrals });
export const useReferralStats = () => useQuery({ queryKey: ["referrals", "stats"], queryFn: api.referralStats });
export const useOutreach = () => useQuery({ queryKey: ["outreach"], queryFn: api.outreach });
export const useQuestions = () => useQuery({ queryKey: ["questions"], queryFn: api.questions });
export const useBlockers = () => useQuery({ queryKey: ["blockers"], queryFn: api.blockers });
export const useProfileFile = (file: string | null) => useQuery({ queryKey: ["profile", file], queryFn: () => api.profile(file ?? ""), enabled: !!file });

// Refetch whatever is on screen now. Call after any write.
export const refreshAll = () => queryClient.invalidateQueries();
