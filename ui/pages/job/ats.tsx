import type { AtsReport, Dimension, Keyword } from "../../../src/api-types";
import { Disclosure, ScoreBar, Section, Skeleton, Tooltip } from "../../components/ui";
import { ApiError, useAtsReport } from "../../lib/api";
import { cn } from "../../lib/cn";

const VERDICT = {
  pass: { text: "text-success-text", label: "Passes" },
  warn: { text: "text-warning-text", label: "Needs work" },
  fail: { text: "text-danger-text", label: "Likely to fail" },
} as const;

const TIER = {
  "parse-and-prefill": "parses the resume to prefill the application, so clean parsing counts more",
  "search-and-review": "recruiters search and review applications, so keywords count more",
  unknown: "default weights",
} as const;

const pct = (x: number) => Math.round(x * 100);
const tone = (x: number) => (x >= 0.8 ? "text-fg" : x >= 0.6 ? VERDICT.warn.text : VERDICT.fail.text);
const byWeight = (a: Keyword, b: Keyword) => b.weight - a.weight;

function Failing({ d, frozen }: { d: Dimension; frozen: boolean }) {
  return (
    <li className="flex flex-col gap-1">
      <span className="flex items-baseline gap-3 text-sm">
        <span className="text-fg">{d.label}</span>
        <span className={cn("tabular font-medium", frozen ? "text-fg" : tone(d.score))}>{pct(d.score)}</span>
      </span>
      {d.findings.length > 0 && (
        <ul className="list-disc space-y-1 pl-5 text-sm text-fg-muted marker:text-fg-subtle">
          {d.findings.map((f, i) => (
            <li key={i}>{f}</li>
          ))}
        </ul>
      )}
    </li>
  );
}

function Terms({
  title,
  items,
  total,
  tone = "neutral",
}: {
  title: string;
  items: Keyword[];
  total?: number;
  tone?: "neutral" | "muted" | "danger" | "success";
}) {
  if (!items.length) return null;
  const chip =
    tone === "danger"
      ? "border-danger/25 bg-danger-soft text-danger-text"
      : tone === "success"
        ? "border-success/25 bg-success-soft text-success-text"
        : tone === "muted"
          ? "border-border/80 bg-subtle text-fg-muted"
          : "border-border bg-subtle text-fg";
  return (
    <div className="flex flex-col gap-1.5">
      <p className="text-xs font-medium text-fg-muted">
        {title}
        {total !== undefined && (
          <span className="ml-1.5 font-normal text-fg-subtle tabular">
            ({items.length} of {total})
          </span>
        )}
      </p>
      <ul className="flex flex-wrap gap-1.5">
        {items.map(k => (
          <li key={k.term} className={cn("inline-flex items-center rounded-md border px-2 py-0.5 text-xs [overflow-wrap:anywhere]", chip)}>
            {k.term}
          </li>
        ))}
      </ul>
    </div>
  );
}

function Report({ r, frozen }: { r: AtsReport; frozen: boolean }) {
  const verdict = VERDICT[r.verdict];
  const failing = r.parse.dimensions.filter(d => d.score < 1 || d.findings.length > 0).sort((a, b) => a.score - b.score);
  const passed = r.parse.dimensions.filter(d => !failing.includes(d));
  const keywords = [...(r.match?.keywords ?? [])].sort(byWeight);
  const missing = keywords.filter(k => !k.found);
  const required = missing.filter(k => k.kind === "required");
  const preferred = missing.filter(k => k.kind === "preferred");
  const general = missing.filter(k => k.kind === "general");
  const found = keywords.filter(k => k.found);
  const quiet = frozen && r.verdict !== "pass";
  const notes = r.platform.tier === "unknown" ? r.platform.notes.filter(n => !n.includes("default weights")) : r.platform.notes;
  const method = r.platform.tier === "unknown" ? "Platform not recognised; default weights are used." : `${TIER[r.platform.tier]}.`;
  const matchDetails = r.match ? (
    <>
      {r.match.titleMatch < 1 && <p className="pane-caption">Title words shared with the posting: {pct(r.match.titleMatch)}%</p>}
      {preferred.length > 0 && <Terms title="Missing preferred" items={preferred} tone="neutral" />}
      {general.length > 0 && <Terms title="Other missing keywords" items={general} tone="muted" />}
      {found.length > 0 && (
        <Disclosure summary={`Found keywords (${found.length})`} inset={false}>
          <ul className="flex flex-wrap gap-1.5">
            {found.map(k => (
              <li
                key={k.term}
                className="inline-flex items-center rounded-md border border-success/25 bg-success-soft px-2 py-0.5 text-xs text-success-text [overflow-wrap:anywhere]"
              >
                {k.term}
              </li>
            ))}
          </ul>
        </Disclosure>
      )}
      {missing.length === 0 && <p className="pane-body">No posting keywords are missing.</p>}
    </>
  ) : (
    <p className="pane-caption">No posting description was available for keyword comparison.</p>
  );
  const parseDetails = (
    <>
      {failing.length > 0 && (
        <ul className="flex flex-col gap-3">
          {failing.map(d => (
            <Failing key={d.id} d={d} frozen={frozen} />
          ))}
        </ul>
      )}
      {passed.length > 0 && (
        <Disclosure summary={`${passed.length} passing parse checks`} inset={false}>
          <ul className="flex flex-col gap-1 text-sm">
            {passed.map(d => (
              <li key={d.id} className="flex justify-between gap-3">
                <span>{d.label}</span>
                <span className="tabular text-fg-muted">{pct(d.score)}</span>
              </li>
            ))}
          </ul>
        </Disclosure>
      )}
    </>
  );
  return (
    <div className="flex flex-col gap-3.5">
      <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2 rounded-lg border border-border/80 bg-subtle/60 px-3.5 py-2.5">
        <div className="flex items-center gap-3">
          <Tooltip content="Passes at 80, needs work from 60; fails if the text can't be extracted">
            <span tabIndex={0} className="tabular inline-flex w-fit items-baseline gap-0.5 leading-none">
              <span className={cn("text-lg font-semibold", quiet ? "text-fg" : verdict.text)}>{r.overall}</span>
              <span className="text-xs font-normal text-fg-subtle">/100</span>
            </span>
          </Tooltip>
          <ScoreBar value={r.overall} threshold={80} className="w-24" />
        </div>
        <span className={cn("text-xs font-medium", quiet ? "text-fg-muted" : verdict.text)}>{verdict.label}</span>
      </div>
      {r.match && (
        <>
          <p className="pane-caption">
            Posting keyword coverage: <span className="tabular font-medium text-fg">{found.length}</span> of <span className="tabular">{keywords.length}</span>
          </p>
          <Terms title="Missing required" items={required} total={keywords.filter(k => k.kind === "required").length} tone={frozen ? "neutral" : "danger"} />
        </>
      )}
      {r.verdict === "pass" && failing.length > 0 && (
        <ul className="flex flex-col gap-3">
          {failing.map(d => (
            <Failing key={d.id} d={d} frozen={frozen} />
          ))}
        </ul>
      )}
      {r.verdict === "pass" ? (
        <Disclosure summary="More ATS details" inset={false}>
          <div className="flex flex-col gap-3">
            {r.match ? (
              <>
                {r.match.titleMatch < 1 && <p className="pane-caption">Title words shared with the posting: {pct(r.match.titleMatch)}%</p>}
                {preferred.length > 0 && <Terms title="Missing preferred" items={preferred} tone="neutral" />}
                {general.length > 0 && <Terms title="Other missing keywords" items={general} tone="muted" />}
                {found.length > 0 && <Terms title="Found keywords" items={found} tone="success" />}
                {missing.length === 0 && <p className="pane-body">No posting keywords are missing.</p>}
              </>
            ) : (
              <p className="pane-caption">No posting description was available for keyword comparison.</p>
            )}
            {passed.length > 0 && (
              <ul className="flex flex-col gap-1">
                {passed.map(d => (
                  <li key={d.id} className="flex justify-between gap-3">
                    <span>{d.label}</span>
                    <span className="tabular">{pct(d.score)}</span>
                  </li>
                ))}
              </ul>
            )}
            <div className="flex flex-col gap-1">
              <p className="pane-caption">{r.platform.tier === "unknown" ? "Scoring method" : `Scored for ${r.platform.label}`}</p>
              <p className="pane-body">{method}</p>
              {notes.map(n => (
                <p key={n} className="pane-caption">
                  {n}
                </p>
              ))}
            </div>
          </div>
        </Disclosure>
      ) : (
        <>
          {matchDetails}
          {parseDetails}
          <Disclosure summary={r.platform.tier === "unknown" ? "Scoring method" : `Scored for ${r.platform.label}`} inset={false}>
            <div className="flex flex-col gap-1">
              <p className="pane-body">{method}</p>
              {notes.map(n => (
                <p key={n} className="pane-caption">
                  {n}
                </p>
              ))}
            </div>
          </Disclosure>
        </>
      )}
    </div>
  );
}

function Loading() {
  return (
    <div aria-hidden className="flex flex-col gap-5">
      <div className="flex flex-col gap-2">
        <Skeleton className="h-7 w-32" />
        <Skeleton className="h-4 w-full max-w-md" />
        <Skeleton className="h-4 w-2/3" />
      </div>
      <div className="flex flex-col gap-3">
        {[0, 1, 2].map(i => (
          <div key={i} className="flex flex-col gap-1.5">
            <Skeleton className="h-4 w-28" />
            <Skeleton className="h-4 w-full max-w-xs" />
          </div>
        ))}
        <Skeleton className="h-4 w-40" />
        <Skeleton className="h-4 w-48" />
      </div>
      <Skeleton className="h-4 w-64" />
    </div>
  );
}

export function AtsPanel({ jobId, version, frozen }: { jobId: number; version: string; frozen: boolean }) {
  const q = useAtsReport(jobId, version, true);
  if (q.isError && q.error instanceof ApiError && q.error.status === 404) return null;
  return (
    <Section title="ATS score">
      {q.isPending ? (
        <Loading />
      ) : q.isError ? (
        <p className="pane-body whitespace-pre-line [overflow-wrap:anywhere] text-fg-muted">Could not score: {q.error.message}</p>
      ) : (
        <Report r={q.data} frozen={frozen} />
      )}
    </Section>
  );
}
