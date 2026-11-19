import { ExternalLink } from "lucide-react";
import type { JobDetail } from "../../../src/api-types";
import { Disclosure, Time } from "../../components/ui";
import { cap, unent } from "../../lib/format";

const SOURCE = (s: string) => (s === "linkedin" ? "LinkedIn" : cap(s));

function SourceLink({ url, source, original }: { url: string; source: string; original?: boolean }) {
  return (
    <a
      href={url}
      target="_blank"
      rel="noopener noreferrer"
      className="pane-body w-fit [overflow-wrap:anywhere] text-accent-text underline-offset-2 hover:underline"
    >
      {original ? `Original posting on ${SOURCE(source)}` : SOURCE(source)}
      <ExternalLink aria-hidden className="ml-1 inline size-3.5 align-[-2px]" />
    </a>
  );
}

export function Posting({ job }: { job: JobDetail }) {
  const desc = job.description ? unent(job.description).trim() : "";
  const long = desc.length > 1800 || desc.split("\n").length > 24;
  const alternatives = job.sources.filter(s => s.url !== job.url);
  const description = <p className="pane-body whitespace-pre-line [overflow-wrap:anywhere] text-fg">{desc}</p>;
  return (
    <div className="flex min-w-0 flex-col gap-4">
      <div className="flex flex-col gap-1">
        <SourceLink url={job.url} source={job.source} original />
        {job.posted_at && <Time at={job.posted_at} prefix="Posted " className="pane-caption" />}
      </div>
      {!desc ? (
        <p className="pane-caption">The description was not captured.</p>
      ) : long ? (
        <Disclosure summary="Show the whole description" inset={false}>
          {description}
        </Disclosure>
      ) : (
        description
      )}
      {alternatives.length > 0 && (
        <Disclosure summary="Other listings" inset={false}>
          <ul className="flex flex-col gap-2">
            {alternatives.map(s => (
              <li key={s.url} className="flex flex-col">
                <SourceLink url={s.url} source={s.source} />
                {s.location && s.location !== job.location && <p className="pane-caption [overflow-wrap:anywhere]">{s.location}</p>}
              </li>
            ))}
          </ul>
        </Disclosure>
      )}
    </div>
  );
}
