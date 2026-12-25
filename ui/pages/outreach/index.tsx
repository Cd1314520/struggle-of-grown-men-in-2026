// Early outreach: today's short emails to the people who hire at companies with a fresh hiring post, a
// new listing or a seed round. Unless outreach.autoSend is on, the app sends nothing: the owner copies a
// draft into his own mail, sends it, and marks it here (src/outreach-leads-api.ts, docs/outreach.md).
import { Check, Copy, ExternalLink, Mail, Search, Trash2, X } from "lucide-react";
import { useState } from "react";
import { toast } from "sonner";
import type { OutreachItem, OutreachState } from "../../../src/api-types";
import { Button, Callout, CompanyMark, EmptyState, ListBody, ListRow, Select, SkeletonRows, Workspace, WorkspaceSection } from "../../components/ui";
import { api, refreshAll, useOutreach } from "../../lib/api";

const STAGES = [
  ["drafted", "Drafted"],
  ["sent", "Sent"],
  ["followed_up", "Followed up"],
  ["replied", "Replied"],
  ["no_response", "No response"],
  ["closed", "Closed"],
] as const;
type Stage = (typeof STAGES)[number][0];
const stageLabel = (s: string) => STAGES.find(([k]) => k === s)?.[1] ?? s;
const KIND = { post: "Hiring post", listing: "New listing", seed: "Seed round", startup: "Startup hiring", applied: "Applied: hiring manager" } as const;

async function copy(text: string, what: string) {
  try {
    await navigator.clipboard.writeText(text);
    toast.success(`${what} copied`);
  } catch {
    toast.error("Could not copy: select the text and copy it by hand");
  }
}

// Why an email opened on the page may no longer be copied, by what the app says now: the app claimed it
// to send it meanwhile, or it moved on or is gone. Null when it still may be.
export function copyRefusal(now: OutreachState, p: OutreachItem["person"]): string | null {
  const lists = [now.today, now.followUps, now.checkFirst, now.waiting, now.replied, now.done];
  const fresh = lists.flat().find(i => i.person.id === p.id);
  if (!fresh) return "This draft is gone; the page was refreshed";
  if (fresh.unsure)
    return fresh.sending ? "The app is sending this email right now: don't send it by hand" : "This email may have gone out already: check Gmail's Sent folder";
  if (fresh.person.stage !== p.stage) return `This email was marked ${stageLabel(fresh.person.stage).toLowerCase()} meanwhile; the page was refreshed`;
  return null;
}

// What Copy email copies, and whether the app then holds that email from its own sending: only the one the
// app may send next, the draft or the follow-up due. Copying an email that went out already holds nothing.
// Null while the follow-up is not drafted.
export function emailToCopy(p: OutreachItem["person"], followUp: boolean): { text: string; hold: boolean } | null {
  if (followUp) return p.followup_body?.trim() ? { text: p.followup_body, hold: true } : null;
  return { text: `${p.subject}\n\n${p.body}`, hold: p.stage === "drafted" };
}

const age = (iso: string) => {
  const hours = Math.max(0, Math.round((Date.now() - Date.parse(iso)) / 3_600_000));
  return hours < 48 ? `${hours} h ago` : `${Math.round(hours / 24)} days ago`;
};

// One person's email, opened. While the app is sending it, or may have sent it, it cannot be copied or
// marked sent by hand (the server refuses that too), so it never goes out twice.
export function Panel({ item, followUp }: { item: OutreachItem; followUp: boolean }) {
  const { person: p, lead } = item;
  const change = async (body: Record<string, unknown>) => {
    await api.changeOutreachPerson(p.id, body);
    void refreshAll();
  };
  const email = emailToCopy(p, followUp);
  // The page may have been opened before the app claimed this email: ask the app first.
  const copyEmail = async () => {
    if (!email) return;
    let why: string | null;
    try {
      why = copyRefusal(await api.outreach(), p);
    } catch {
      why = "Could not reach the app to check this email is still yours to send";
    }
    if (why) {
      toast.error(why);
      void refreshAll();
      return;
    }
    // The app holds the email from its own sending while the owner sends it by hand; it refuses when it
    // claimed the email, or sent it, since the check above (it checks the stage the page shows), and the
    // page then shows its error and refreshes.
    if (email.hold)
      try {
        await api.changeOutreachPerson(p.id, { hold: true, from: p.stage });
      } catch {
        void refreshAll();
        return;
      }
    await copy(email.text, "Email");
  };
  return (
    <div className="space-y-3 pb-4">
      {item.sending && (
        <Callout tone="accent" title="The app is sending this email">
          It started at {new Date(item.unsure ?? "").toLocaleString()}. Wait a minute for it to finish before you do anything with it.
        </Callout>
      )}
      {item.unsure && !item.sending && (
        <Callout tone="warning" title="This email may have gone out already">
          {item.copied ? (
            <>
              You copied this email to send by hand ({new Date(item.unsure).toLocaleString()}). Did you send it? Look for it in Gmail&apos;s Sent folder.
              {p.stage === "drafted" ? " If it was not sent, the app sends it again." : " If it was not sent, the app may send it."}
            </>
          ) : (
            <>
              The app stopped while sending it ({new Date(item.unsure).toLocaleString()}). Look for it in Gmail&apos;s Sent folder before you send it, then say
              what you found; the app will not send it again either way.
            </>
          )}
          <div className="mt-2 flex flex-wrap gap-2">
            <Button size="sm" variant="primary" icon={<Check />} onClick={() => void change({ unsure: "sent" })}>
              It was sent
            </Button>
            <Button size="sm" icon={<X />} onClick={() => void change({ unsure: "not_sent" })}>
              It was not sent
            </Button>
          </div>
        </Callout>
      )}
      <p className="text-sm text-fg-muted">
        {lead.what_they_do} {lead.why_fit && <span className="text-fg">Fit: {lead.why_fit}</span>}
      </p>
      <div className="space-y-1.5">
        <div className="flex flex-wrap items-center gap-2">
          <span className="flex-1 text-sm font-medium text-fg">
            {followUp ? "Follow-up (reply to your first email)" : "Email"} to {p.email}
          </span>
          <Button size="sm" icon={<Copy />} onClick={() => void copy(p.email, "Address")}>
            Copy address
          </Button>
          <Button size="sm" icon={<Copy />} disabled={!!item.unsure || !email} onClick={() => void copyEmail()}>
            Copy email
          </Button>
        </div>
        <pre className="rounded-md border border-border bg-subtle p-3 font-sans text-sm whitespace-pre-wrap text-fg">
          {!email ? "The follow-up is drafted once a day; it will appear here." : followUp ? email.text : `Subject: ${email.text}`}
        </pre>
      </div>
      <div className="flex flex-wrap items-center gap-2">
        {p.stage === "drafted" && (
          <Button size="sm" variant="primary" icon={<Check />} disabled={!!item.unsure} onClick={() => void change({ stage: "sent" })}>
            Mark sent
          </Button>
        )}
        {followUp && (
          <Button size="sm" variant="primary" icon={<Check />} disabled={!!item.unsure} onClick={() => void change({ stage: "followed_up" })}>
            Mark follow-up sent
          </Button>
        )}
        {p.email_confidence === "low" && !p.promoted && (
          <Button size="sm" icon={<Check />} onClick={() => void change({ promote: true })}>
            Address checked
          </Button>
        )}
        <Select<Stage>
          aria-label="Where this person stands"
          prefix="Stage"
          value={p.stage}
          options={STAGES.map(([value, label]) => ({ value, label }))}
          onValueChange={stage => void change({ stage })}
        />
        <Button size="sm" variant="ghost" icon={<ExternalLink />} asChild>
          <a href={lead.source_url} target="_blank" rel="noreferrer">
            Source
          </a>
        </Button>
        {p.profile_url && (
          <Button size="sm" variant="ghost" icon={<ExternalLink />} asChild>
            <a href={p.profile_url} target="_blank" rel="noreferrer">
              About {p.name.split(" ")[0]}
            </a>
          </Button>
        )}
        <Button
          size="sm"
          variant="ghost"
          icon={<Trash2 />}
          onClick={() =>
            void api.dropOutreachLead(lead.id).then(() => {
              toast.success(`${lead.company} dropped`);
              void refreshAll();
            })
          }
        >
          Drop {lead.company}
        </Button>
      </div>
    </div>
  );
}

function Row({ item, open, onToggle, followUp = false }: { item: OutreachItem; open: boolean; onToggle: () => void; followUp?: boolean }) {
  const { person: p, lead } = item;
  const likes = lead.kind === "post" ? (lead.likes === null ? ", likes unknown" : `, ${lead.likes} likes`) : "";
  const address = `${p.email} (${p.email_source}${p.email_confidence === "high" ? "" : `, ${p.email_confidence}`})`;
  return (
    <div>
      <ListRow
        role="button"
        tabIndex={0}
        onClick={onToggle}
        onKeyDown={e => {
          if (e.key !== "Enter" && e.key !== " ") return;
          e.preventDefault();
          onToggle();
        }}
        className="cursor-pointer hover:bg-subtle"
        selected={open}
        lead={<CompanyMark name={lead.company} />}
        title={`${p.name}, ${p.role}`}
        secondary={<span>{`${lead.company} · ${KIND[lead.kind]}, ${age(lead.posted_at)}${likes}`}</span>}
        gist={address}
        fact={item.sending ? "Sending" : item.unsure ? "Check Sent" : stageLabel(p.stage)}
      />
      {open && (
        <div className="border-b border-border px-(--list-x) pt-3">
          <Panel item={item} followUp={followUp} />
        </div>
      )}
    </div>
  );
}

function Section({ title, items, followUp, empty }: { title: string; items: OutreachItem[]; followUp?: boolean; empty?: string }) {
  const [openId, setOpenId] = useState<number | null>(null);
  if (!items.length && !empty) return null;
  return (
    <WorkspaceSection title={title} count={items.length} flush>
      {items.length ? (
        <ListBody label={title}>
          {items.map(item => (
            <Row
              key={item.person.id}
              item={item}
              followUp={followUp ?? false}
              open={openId === item.person.id}
              onToggle={() => {
                setOpenId(o => (o === item.person.id ? null : item.person.id));
              }}
            />
          ))}
        </ListBody>
      ) : (
        <EmptyState
          icon={<Check />}
          title={empty ?? ""}
          description="The scout looks for more every few hours while fewer drafts wait than today has room for."
        />
      )}
    </WorkspaceSection>
  );
}

function Notes({ state }: { state: OutreachState }) {
  return (
    <div className="space-y-3 px-(--list-x) pt-4 empty:hidden">
      {!state.sendFrom && (
        <Callout tone="warning" title="Set the address you send from">
          Add <code>outreach: {"{ sendFrom: you@school.edu }"}</code> to config.local.yml so drafts are signed for it.
        </Callout>
      )}
      {!state.gmail && (
        <Callout tone="accent" title="Replies are marked by hand">
          The app cannot read the mailbox you send from, so set a person to Replied when they write back.
        </Callout>
      )}
    </div>
  );
}

export function OutreachPage() {
  const { data: state, isLoading } = useOutreach();
  const [busy, setBusy] = useState<"run" | "mail" | null>(null);
  const all = state ? [state.today, state.followUps, state.checkFirst, state.waiting, state.replied, state.done].flat() : [];
  return (
    <Workspace
      loading={isLoading}
      bar={{
        title: "Early outreach",
        count: all.length,
        noun: "people",
        hint: "Nothing here sends an email: copy a draft into your own mail, send it, then mark it sent.",
        actions: (
          <>
            {state?.gmail && (
              <Button
                size="sm"
                icon={<Mail />}
                loading={busy === "mail"}
                onClick={() => {
                  setBusy("mail");
                  void api
                    .checkOutreachMail()
                    .then(r => {
                      toast.success(`${r.checked} checked, ${r.replied} replied`);
                      void refreshAll();
                    })
                    .finally(() => {
                      setBusy(null);
                    });
                }}
              >
                Check mail
              </Button>
            )}
            <Button
              size="sm"
              variant="primary"
              icon={<Search />}
              loading={busy === "run"}
              onClick={() => {
                setBusy("run");
                void api
                  .runOutreach()
                  .then(() => toast.success("The scout is looking for leads; drafts appear here as it finds them"))
                  .finally(() => {
                    setBusy(null);
                  });
              }}
            >
              Find leads now
            </Button>
          </>
        ),
      }}
    >
      {!state ? (
        <SkeletonRows />
      ) : (
        <>
          <dl className="flex min-h-12 shrink-0 flex-wrap items-center gap-x-8 gap-y-1 border-b border-border px-(--list-x) py-2">
            {[
              { label: "Sent today", value: `${state.sentToday} of ${state.perDay}` },
              { label: "Follow-ups due", value: state.followUps.length },
              { label: "Replied", value: state.replied.length },
              { label: "Send from", value: state.sendFrom ?? "not set" },
            ].map(s => (
              <div key={s.label} className="flex items-baseline gap-2">
                <dt className="text-sm text-fg-muted">{s.label}</dt>
                <dd className="tabular text-sm font-semibold text-fg">{s.value}</dd>
              </div>
            ))}
          </dl>
          <Notes state={state} />
          <Section title="Today's emails" items={state.today} empty="No drafts waiting" />
          <Section title="Follow-ups due" items={state.followUps} followUp />
          <Section title="Check this address first" items={state.checkFirst} />
          <Section title="Waiting" items={state.waiting} />
          <Section title="Replied" items={state.replied} />
          <Section title="Done" items={state.done} />
        </>
      )}
    </Workspace>
  );
}
