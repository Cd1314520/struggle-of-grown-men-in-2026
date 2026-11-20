import type { AtsReport, Dimension, Keyword } from "../../../src/api-types";
import { Disclosure, Section, Skeleton, Tooltip } from "../../components/ui";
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

function Terms({ title, items, total, className }: { title: string; items: Keyword[]; total?: number; className?: string }) {
  if (!items.length) return null;
  return (
    <div className="flex flex-col gap-1">
      <p className="pane-caption">
        {title}
        {total !== undefined && (
          <span className="ml-1.5 tabular">
            ({items.length} of {total})
          </span>
        )}
      </p>
      <ul className={cn("flex flex-col gap-1", className)}>
        {items.map(k => (
          <li key={k.term} className="[overflow-wrap:anywhere]">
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
      <p className="pane-caption">
        Posting keyword coverage: {found.length} of {keywords.length}
      </p>
      {r.match.titleMatch < 1 && <p className="pane-caption">Title words shared with the posting: {pct(r.match.titleMatch)}%</p>}
      {preferred.length > 0 && <Terms title="Missing preferred" items={preferred} className="text-fg" />}
      {general.length > 0 && <Terms title="Other missing keywords" items={general} className="text-fg-muted" />}
      {found.length > 0 &&
        (r.verdict === "pass" ? (
          <Terms title="Found keywords" items={found} className="text-fg" />
        ) : (
          <Disclosure summary={`Found keywords (${found.length})`}>
            <ul className="flex flex-col gap-1">
              {found.map(k => (
                <li key={k.term} className="[overflow-wrap:anywhere]">
                  {k.term}
                </li>
              ))}
            </ul>
          </Disclosure>
        ))}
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
      {passed.length > 0 &&
        (r.verdict === "pass" ? (
          <ul className="flex flex-col gap-1">
            {passed.map(d => (
              <li key={d.id} className="flex justify-between gap-3">
                <span>{d.label}</span>
                <span className="tabular">{pct(d.score)}</span>
              </li>
            ))}
          </ul>
        ) : (
          <Disclosure summary={`${passed.length} passing parse checks`}>
            <ul className="flex flex-col gap-1">
              {passed.map(d => (
                <li key={d.id} className="flex justify-between gap-3">
                  <span>{d.label}</span>
                  <span className="tabular">{pct(d.score)}</span>
                </li>
              ))}
            </ul>
          </Disclosure>
        ))}
    </>
  );
  return (
    <div className="flex flex-col gap-3">
      <div className="flex flex-col gap-1">
        <Tooltip content="Passes at 80, needs work from 60; fails if the text can't be extracted">
          <span tabIndex={0} className={cn("tabular pane-heading", quiet ? "text-fg" : verdict.text)}>
            {r.overall}/100
          </span>
        </Tooltip>
        <p className={cn("pane-body", quiet ? "text-fg-muted" : verdict.text)}>{verdict.label}</p>
      </div>
      {r.match && (
        <>
          <p className="pane-caption">
            Posting keyword coverage: {found.length} of {keywords.length}
          </p>
          <Terms
            title="Missing required"
            items={required}
            total={keywords.filter(k => k.kind === "required").length}
            className={frozen ? "text-fg" : "text-danger-text"}
          />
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
                {preferred.length > 0 && <Terms title="Missing preferred" items={preferred} className="text-fg" />}
                {general.length > 0 && <Terms title="Other missing keywords" items={general} className="text-fg-muted" />}
                {found.length > 0 && <Terms title="Found keywords" items={found} className="text-fg" />}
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
