// Interview prep, once the employer has moved an application on: a prep note an agent writes on request,
// and the candidate's story bank (profile/story-bank.md) to pick stories from (src/interview.ts).
import { NotebookPen } from "lucide-react";
import { useState } from "react";
import type { JobDetail } from "../../../src/api-types";
import { Button, Disclosure, Markdown, Time } from "../../components/ui";
import { api, queryClient } from "../../lib/api";

export function InterviewPrep({ job }: { job: JobDetail }) {
  const prep = job.interviewPrep;
  const [asked, setAsked] = useState(false);
  if (!prep) return null;
  const writing = prep.writing || asked;
  const write = () => {
    setAsked(true);
    void api
      .prepNote(job.id)
      .catch(() => undefined)
      .finally(() => {
        setAsked(false);
        void queryClient.invalidateQueries({ queryKey: ["job", job.id] });
      });
  };
  return (
    <section className="border-b border-border py-4">
      <div className="flex flex-wrap items-center gap-2">
        <h2 className="pane-heading mr-auto text-fg">Interview prep</h2>
        <Button variant="secondary" size="sm" onClick={write} disabled={writing}>
          <NotebookPen />
          {writing ? "Writing…" : prep.note ? "Rewrite note" : "Write a note"}
        </Button>
      </div>
      {prep.noteAt && (
        <p className="pane-caption mt-1">
          <Time at={prep.noteAt} prefix="Updated " />
        </p>
      )}
      {prep.note ? (
        <Markdown
          text={prep.note}
          className="pane-body mt-3 break-words [overflow-wrap:anywhere] [&_pre]:whitespace-pre-wrap [&_h1]:font-semibold [&_h2]:font-semibold [&_h3]:font-semibold"
        />
      ) : (
        <p className="pane-caption mt-3">A short note for your next round.</p>
      )}
      {prep.stories && (
        <Disclosure id={`stories:${job.id}`} summary="Your story bank">
          <Markdown
            text={prep.stories}
            className="pane-body break-words [overflow-wrap:anywhere] [&_pre]:whitespace-pre-wrap [&_h1]:font-semibold [&_h2]:font-semibold [&_h3]:font-semibold"
          />
        </Disclosure>
      )}
    </section>
  );
}
