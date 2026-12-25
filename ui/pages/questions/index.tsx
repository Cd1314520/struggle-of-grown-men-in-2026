import { ArrowRight, CheckCheck, CircleAlert, PanelRight } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { toast } from "sonner";
import type { QuestionGroup } from "../../../src/questions";
import { COLUMN, ListDetail, NoMatch, useRecordHistory } from "../../components/list";
import { Button, EmptyState, ListNotice, SearchInput, Skeleton, SkeletonRows, Workspace } from "../../components/ui";
import { api, queryClient, refreshAll, useQuestions } from "../../lib/api";
import { cn } from "../../lib/cn";
import { useHotkeys } from "../../lib/hotkeys";
import { TABLET, useMedia, WIDE } from "../../lib/media";
import { navigate, useRoute } from "../../lib/router";
import { FocusPane, type Answer } from "./focus";
import { byAsked, choices, drafts, elsewhere, isQuestion, matches, nextAfter, shownIndex } from "./model";
import { Queue } from "./queue";

const HOLD_MS = 600;

const open = (key: string | null) => {
  navigate(key ? `questions/${encodeURIComponent(key)}` : "questions", { replace: true });
};

function Elsewhere({ groups }: { groups: readonly QuestionGroup[] }) {
  const { total, text } = elsewhere(groups);
  if (!total) return null;
  return (
    <ListNotice
      tone="warning"
      icon={<CircleAlert />}
      action={
        <Button asChild size="sm" variant="link" className="px-0 touch:px-0">
          <a href="#pipeline?group=needs_you">
            Pipeline
            <ArrowRight />
          </a>
        </Button>
      }
    >
      {total.toLocaleString()} more {total === 1 ? "waits" : "wait"} on you{text && ":"}
      {text && <span className="block text-fg-muted">{text}</span>}
    </ListNotice>
  );
}

function Loading() {
  return (
    <div className="flex lg:h-(--app-h)">
      <div className={cn("w-full", COLUMN)}>
        <Workspace frame="column" aria-label="Questions" bar={{ title: "Questions", search: <Skeleton className="h-8 w-full touch:h-10" /> }}>
          <SkeletonRows rows={8} />
        </Workspace>
      </div>
      <div className="hidden flex-1 flex-col bg-surface lg:flex">
        <div className="h-12 shrink-0 border-b border-border" />
        <div className="flex w-full max-w-3xl flex-col gap-4 px-6 pt-10">
          <Skeleton className="h-7 w-3/5" />
          <Skeleton className="h-4 w-2/5" />
          <Skeleton className="mt-6 h-12 w-full" />
          <Skeleton className="h-12 w-full" />
        </div>
      </div>
    </div>
  );
}

export function QuestionsPage() {
  const { parts } = useRoute();
  const routeKey = parts[0] ?? null;
  const wide = useMedia(WIDE),
    tablet = useMedia(TABLET);
  const { data, isPending, isError, refetch } = useQuestions();
  const groups = useMemo(() => byAsked((data ?? []).filter(isQuestion)), [data]);
  const [search, setSearch] = useState("");
  const searchBox = useRef<HTMLInputElement>(null);
  const shown = useMemo(() => (search.trim() ? groups.filter(g => matches(g, search)) : groups), [groups, search]);

  const [last, setLast] = useState<{ key: string | null; index: number }>({ key: null, index: 0 });
  const index = shownIndex(shown, routeKey, last);
  const current = shown[index];
  if (current && (current.key !== last.key || index !== last.index)) setLast({ key: current.key, index });

  const [sending, setSending] = useState<Answer["via"] | null>(null);
  const [focusNext, setFocusNext] = useState<string | null>(null);
  const [saves, setSaves] = useState(0);
  const holdUntil = useRef(0);
  const unasked = current && current.key !== routeKey ? current.key : null;
  useEffect(() => {
    // A question that came up by itself, because the one before it closed, takes no answer at first.
    if (unasked) holdUntil.current = Date.now() + HOLD_MS;
  }, [unasked]);
  const { onListClick, close } = useRecordHistory({ isOpen: !!routeKey, closable: !wide, list: () => "questions", rows: "a[data-question]" });

  const move = (by: 1 | -1) => {
    const next = shown[Math.min(shown.length - 1, Math.max(0, index + by))];
    if (next && next !== current) open(next.key);
  };
  const skip = () => {
    open(shown[(index + 1) % shown.length]?.key ?? null);
  };

  useHotkeys([
    {
      key: "j",
      run: () => {
        move(1);
      },
    },
    {
      key: "k",
      run: () => {
        move(-1);
      },
    },
    {
      key: "/",
      run: () => {
        searchBox.current?.focus();
      },
    },
  ]);

  const answer = async (a: Answer, group: QuestionGroup) => {
    const before = shown.map(g => g.key);
    setSending(a.via);
    try {
      const latest = await queryClient.query({ queryKey: ["questions"], queryFn: api.questions, staleTime: 0 });
      if (!latest.some(g => g.jobs.some(j => j.gateId === a.gateId))) {
        void refreshAll();
        toast("This question has already changed.");
        return;
      }
      const result = await api.answer(a.gateId, a.answer, a.scope);
      drafts.delete(group.key);
      await refreshAll();
      const left = byAsked((queryClient.getQueryData<QuestionGroup[]>(["questions"]) ?? []).filter(g => isQuestion(g) && matches(g, search)));
      const next = nextAfter(group, before, left);
      const n = result.jobIds.length;
      const followUp = next && !before.includes(next.key);
      const saved = n > 1 ? `Saved, ${n} applications queued` : followUp ? "Saved, it asks one more question" : "Saved, application queued";
      toast.success(a.scope === "bank" ? `${saved}; adding it to your answers` : saved);
      holdUntil.current = Date.now() + HOLD_MS;
      setFocusNext(next && !choices(next).length && matchMedia(WIDE).matches ? next.key : null);
      setSaves(s => s + 1);
      open(next?.key ?? null);
    } catch {
      void refreshAll();
    } finally {
      setSending(null);
    }
  };

  if (isPending) return <Loading />;
  if (isError)
    return (
      <Workspace bar={{ title: "Questions" }}>
        <EmptyState
          className="pt-24"
          icon={<CircleAlert />}
          title="Couldn't load the questions"
          action={
            <Button
              onClick={() => {
                void refetch();
              }}
            >
              Try again
            </Button>
          }
        />
      </Workspace>
    );

  if (!groups.length)
    return (
      <Workspace aria-label="Questions" bar={{ title: "Questions" }} notice={<Elsewhere groups={data} />}>
        <EmptyState className="pt-24" icon={<CheckCheck />} title="All caught up" />
      </Workspace>
    );

  if (groups.length === 1 && current) {
    return (
      <Workspace
        aria-label="Questions"
        bodyRole="none"
        bar={{ title: "Questions", count: 1, ...(tablet && { noun: "to answer" }) }}
        notice={<Elsewhere groups={data} />}
      >
        <div role="region" aria-label="Open question" className="h-full min-h-0">
          <FocusPane
            key={`${current.key}:${saves}`}
            group={current}
            index={0}
            total={1}
            sending={sending}
            autoFocus={focusNext === current.key}
            canAnswer={() => Date.now() >= holdUntil.current}
            onAnswer={(a, g) => void answer(a, g)}
            onMove={move}
            onSkip={skip}
            onBack={close}
          />
        </div>
      </Workspace>
    );
  }
  return (
    <ListDetail
      layout="column"
      label="Open question"
      open={!!routeKey && !!current}
      onListClick={onListClick}
      detail={
        current && (
          <FocusPane
            key={`${current.key}:${saves}`}
            group={current}
            index={index}
            total={shown.length}
            sending={sending}
            autoFocus={focusNext === current.key}
            canAnswer={() => Date.now() >= holdUntil.current}
            onAnswer={(a, g) => void answer(a, g)}
            onMove={move}
            onSkip={skip}
            onBack={close}
          />
        )
      }
      empty={
        shown.length ? (
          <EmptyState icon={<PanelRight />} title="No question open" description="Pick a question from the queue to answer it." className="h-full" />
        ) : null
      }
    >
      <Workspace
        frame="column"
        aria-label="Questions"
        bodyRole="none"
        bar={{
          title: "Questions",
          count: search.trim() ? shown.length : groups.length,
          ...(tablet && { noun: "to answer" }),
          ...((groups.length > 1 || search) && {
            search: (
              <SearchInput
                ref={searchBox}
                value={search}
                onValueChange={setSearch}
                placeholder="Filter by question or employer"
                aria-label="Filter questions"
              />
            ),
          }),
        }}
        notice={<Elsewhere groups={data} />}
      >
        {current ? (
          <Queue groups={shown} selected={current.key} desktopOnly={!routeKey} />
        ) : (
          <NoMatch
            noun="questions"
            q={search}
            filtered={false}
            onClear={() => {
              setSearch("");
            }}
          />
        )}
      </Workspace>
    </ListDetail>
  );
}
