import type { ListRow as Row } from "../../../src/api-types";
import type { RowLink } from "../../components/list";
import { MatchExcerpt } from "../../components/list/match-excerpt";
import { CompanyMark, ListRow, NewBadge, Time } from "../../components/ui";
import { cap, place, unent } from "../../lib/format";
import { FitFact } from "../job/fit";

const BLOCKER: Record<string, string> = {
  site_down: "Site down",
  blocked: "Blocked by site",
  no_form: "No application form",
  login: "Login wall",
  captcha: "Captcha",
  browser: "Browser failed",
  other: "Blocked",
  unknown: "Blocked",
};

const GATE: Record<string, string> = {
  question: "a question",
  manual: "a browser hand-off",
  cover_letter: "a cover letter",
  confirm_submit: "the submit OK",
  submission_ambiguous: "an unclear submission",
};

function shortReason(label: string) {
  const text = label.replace(/^(cleared|stopped):\s*/i, "").replace(/\s*\(see blockers\)\s*$/i, "");
  const blocker = BLOCKER[text];
  if (blocker) return blocker;
  const gate = /^stuck on an? (\w+) gate for over a day$/i.exec(text)?.[1];
  if (gate) return `Stuck on ${GATE[gate] ?? gate.replace(/_/g, " ")} for over a day`;
  const parked = /^parked since before (\S+) without an answer$/i.exec(text)?.[1];
  if (parked) return `Unanswered since before ${parked}`;
  if (/^lever hcaptcha/i.test(text)) return "Lever hCaptcha blocks submits";
  return cap(text);
}

export function ArchiveRow({ job, threshold, newDays, at, link }: { job: Row; threshold: number | null; newDays: number; at: string | number; link: RowLink }) {
  const why = job.reason;
  const label = why && shortReason(why.label);
  const where = job.location?.trim() ? place(job.location) : null;
  return (
    <ListRow
      {...link}
      lead={<CompanyMark name={job.company} />}
      title={unent(job.title)}
      badge={job.is_new && <NewBadge days={newDays} />}
      secondary={where ? `${unent(job.company)} · ${where}` : unent(job.company)}
      gist={
        label && (
          <>
            <span className="block font-medium text-fg">{label}</span>
            {why.detail && <span className="pane-caption line-clamp-2 block">{why.detail}</span>}
          </>
        )
      }
      snippet={job.match && <MatchExcerpt match={job.match} />}
      fact={
        <>
          {job.score !== null && <FitFact value={job.score} threshold={threshold} />}
          <Time at={at} short />
        </>
      }
    />
  );
}
