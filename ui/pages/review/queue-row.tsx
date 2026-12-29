import type { ListRow as Row } from "../../../src/api-types";
import type { RowLink } from "../../components/list";
import { MatchExcerpt } from "../../components/list/match-excerpt";
import { CompanyMark, ListRow, NewBadge, Time } from "../../components/ui";
import { cap, place, unent } from "../../lib/format";
import { FitFact } from "../job/fit";

function noteReason(job: Row): string | null {
  const note = (job.note ?? "").trim().replace(/^needs your review:\s*/i, "");
  if (!note) return null;
  if (/\(auto apply allows \d+/i.test(note)) return "Already applying here";
  const unclear = /^the posting does not settle:\s*(.+)$/i.exec(note);
  if (unclear?.[1]) return `Unclear: ${unclear[1]}`;
  return cap(note);
}

export function QueueRow({
  job,
  threshold,
  newDays,
  underCompany,
  link,
}: {
  job: Row;
  threshold: number | null;
  newDays: number;
  underCompany: boolean;
  link: RowLink;
}) {
  const where = job.location?.trim() ? place(job.location) : null;
  const reason = noteReason(job);
  const secondary = underCompany ? where : [unent(job.company), where].filter(Boolean).join(" · ");
  return (
    <ListRow
      {...link}
      lead={!underCompany ? <CompanyMark name={job.company} /> : undefined}
      title={unent(job.title)}
      titleClassName="line-clamp-2"
      badge={job.is_new && <NewBadge days={newDays} />}
      secondary={secondary && <span className="line-clamp-1">{secondary}</span>}
      gist={
        reason ? (
          <span className="line-clamp-1 break-words whitespace-normal text-warning-text">{reason}</span>
        ) : job.appliedThere > 0 ? (
          <span className="text-fg-subtle">Applied here before</span>
        ) : null
      }
      snippet={job.match && <MatchExcerpt match={job.match} />}
      fact={
        <>
          <FitFact value={job.score} threshold={threshold} />
          <Time at={job.opened_at} short />
        </>
      }
    />
  );
}
