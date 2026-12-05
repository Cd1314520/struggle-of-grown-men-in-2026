import { Download, ExternalLink, FileText, PenLine } from "lucide-react";
import { useState } from "react";
import type { JobDetail } from "../../../src/api-types";
import { Button, Disclosure, Section, Skeleton, Time } from "../../components/ui";
import { cn } from "../../lib/cn";
import { resumeChangesOf } from "./model";
import { AtsPanel } from "./ats";

function Diff({ diff }: { diff: string }) {
  return (
    <pre className="max-h-[480px] overflow-auto rounded-lg border border-border bg-subtle/50 py-2 font-mono text-xs leading-5">
      {diff.split("\n").map((l, i) => (
        <span
          key={i}
          className={cn(
            "block px-3 whitespace-pre-wrap",
            l.startsWith("+")
              ? "bg-success-soft text-success-text"
              : l.startsWith("-")
                ? "bg-danger-soft text-danger-text"
                : l.startsWith("@@")
                  ? "text-info-text"
                  : "text-fg-muted",
          )}
        >
          {l || " "}
        </span>
      ))}
    </pre>
  );
}

function Page({ job }: { job: JobDetail }) {
  const [failed, setFailed] = useState(false);
  const [loaded, setLoaded] = useState(false);
  if (failed)
    return (
      <div className="flex flex-col items-center justify-center gap-2 rounded-lg border border-dashed border-border px-6 py-10 text-center">
        <FileText className="size-6 text-fg-subtle" />
        <p className="text-sm text-fg-muted">The preview could not be rendered.</p>
      </div>
    );
  return (
    <a
      href={`/api/jobs/${job.id}/resume.pdf`}
      target="_blank"
      rel="noopener noreferrer"
      className="relative block aspect-[8.5/11] w-full overflow-hidden rounded-sm bg-white shadow-md ring-1 ring-border transition-shadow hover:shadow-lg"
    >
      {!loaded && <Skeleton className="absolute inset-0 rounded-none" />}
      <img
        src={`/api/jobs/${job.id}/resume.png?v=${job.resume_sha ?? job.updated_at}`}
        alt="First page of the tailored resume"
        className="w-full"
        onLoad={() => {
          setLoaded(true);
        }}
        onError={() => {
          setFailed(true);
        }}
      />
    </a>
  );
}

export function Resume({ job, onRedo }: { job: JobDetail; onRedo?: (() => void) | undefined }) {
  const changes = resumeChangesOf(job.resume_changes);
  return (
    <div className={cn("grid grid-cols-1 gap-6", job.hasPdf && "@2xl:grid-cols-[minmax(0,1fr)_240px] @3xl:grid-cols-[minmax(0,1fr)_300px]")}>
      <div className="flex min-w-0 flex-col gap-6">
        {job.resumeFrozen && (
          <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-2 rounded-lg border border-border/80 bg-subtle/60 px-3.5 py-2.5">
            <div className="min-w-0">
              <p className="text-sm font-medium text-fg">{job.submitted_at ? "Resume sent with application" : "Locked for this application"}</p>
              {job.resume_frozen_at && <Time at={job.resume_frozen_at} prefix="Frozen " className="text-xs text-fg-muted" />}
            </div>
            {job.hasPdf && (
              <div className="flex items-center gap-1.5 @2xl:hidden">
                <Button asChild size="sm" variant="secondary">
                  <a href={`/api/jobs/${job.id}/resume.pdf`} target="_blank" rel="noopener noreferrer">
                    <ExternalLink aria-hidden />
                    Open PDF
                  </a>
                </Button>
              </div>
            )}
          </div>
        )}
        {job.hasPdf && !job.resumeFrozen && <AtsPanel jobId={job.id} version={job.resume_sha ?? job.updated_at} frozen={false} />}
        <Section
          title="What changed"
          count={changes.length || undefined}
          actions={
            onRedo &&
            !job.resumeFrozen && (
              <Button size="sm" variant="secondary" icon={<PenLine />} onClick={onRedo}>
                Change resume
              </Button>
            )
          }
        >
          {changes.length ? (
            <ul className="pane-body flex list-disc flex-col gap-2 pl-5 text-fg marker:text-fg-subtle">
              {changes.map(c => (
                <li key={c} className="[overflow-wrap:anywhere]">
                  {c}
                </li>
              ))}
            </ul>
          ) : (
            <p className="pane-caption">Nothing recorded. This is your base resume.</p>
          )}
          {!job.hasPdf && <p className="mt-3 pane-caption">{job.resumeFrozen ? "No PDF on file." : "No PDF yet."}</p>}
        </Section>
        {job.hasPdf && job.resumeFrozen && <AtsPanel jobId={job.id} version={job.resume_sha ?? job.updated_at} frozen />}
      </div>
      {job.hasPdf && (
        <div className="flex flex-col gap-3 @2xl:mt-1">
          <Page key={`${job.id}:${job.resume_sha ?? job.updated_at}`} job={job} />
          <div className="flex gap-2">
            <Button asChild size="sm" className="flex-1">
              <a href={`/api/jobs/${job.id}/resume.pdf`} target="_blank" rel="noopener noreferrer">
                <ExternalLink aria-hidden />
                Open
              </a>
            </Button>
            <Button asChild size="sm" variant="ghost">
              <a href={`/api/jobs/${job.id}/resume.pdf`} download={job.pdfName}>
                <Download aria-hidden />
                Download
              </a>
            </Button>
          </div>
        </div>
      )}
      {job.diff && (
        <div className={cn("min-w-0", job.hasPdf && "@2xl:col-span-2")}>
          <Disclosure id="resume-diff" summary="Source diff against your base resume" inset={false}>
            <Diff diff={job.diff} />
          </Disclosure>
        </div>
      )}
    </div>
  );
}
