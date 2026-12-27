// Referrals: who to contact today, and every conversation with its next step and drafts to copy. The app
// never sends a message and never opens LinkedIn: the owner copies a draft, sends it from their own
// browser or mail, and marks where the contact stands (src/outreach.ts).
import { ChevronRight, Copy, ExternalLink, Mail, Plus, Trash2, TriangleAlert, Upload, UserPlus } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { toast } from "sonner";
import type { ReferralContact, ReferralsState } from "../../../src/api-types";
import {
  Button,
  CompanyMark,
  ConfirmDialog,
  Dialog,
  DialogContent,
  Disclosure,
  EmptyState,
  Field,
  Input,
  ListBody,
  ListNotice,
  ListRow,
  ScoreBadge,
  SearchInput,
  Segments,
  Select,
  SkeletonRows,
  Textarea,
  Workspace,
  WorkspaceSection,
} from "../../components/ui";
import { api, refreshAll, useReferrals } from "../../lib/api";
import { cn } from "../../lib/cn";
import { href } from "../../lib/router";
import { ReferralStatsTab } from "./stats";

const STAGES = [
  ["drafted", "Drafted"],
  ["requested", "Invite sent"],
  ["connected", "Connected"],
  ["messaged", "Messaged"],
  ["followed_up", "Followed up"],
  ["replied", "Replied"],
  ["referred", "Referred"],
  ["declined", "Declined"],
  ["no_response", "No response"],
  ["closed", "Closed"],
] as const;
type Stage = (typeof STAGES)[number][0];
const stageLabel = (s: string) => STAGES.find(([k]) => k === s)?.[1] ?? s;
const RELATIONS = ["engineer", "manager", "alumni", "recruiter", "connection"] as const;
type Relation = (typeof RELATIONS)[number];

async function copy(text: string, what: string) {
  try {
    await navigator.clipboard.writeText(text);
    toast.success(`${what} copied`);
  } catch {
    toast.error("Could not copy: select the text and copy it by hand");
  }
}

// One draft: its text as it will be sent, and a button that copies it.
function Draft({ label, text }: { label: string; text: string }) {
  if (!text) return null;
  return (
    <div className="space-y-2">
      <div className="flex flex-wrap items-center gap-2">
        <span className="pane-body min-w-0 flex-1 font-medium">{label}</span>
        <span className="pane-caption">{text.length} characters</span>
        <Button size="sm" icon={<Copy />} onClick={() => void copy(text, label)}>
          Copy
        </Button>
      </div>
      <pre className="pane-body max-w-[56rem] rounded-md border border-border bg-subtle p-3 font-sans whitespace-pre-wrap [overflow-wrap:anywhere]">{text}</pre>
    </div>
  );
}

function ContactPanel({ c, state }: { c: ReferralContact; state: ReferralsState }) {
  const [notes, setNotes] = useState(c.notes);
  const [email, setEmail] = useState(c.email ?? "");
  const [removing, setRemoving] = useState(false);
  const change = async (body: Record<string, unknown>) => {
    await api.changeContact(c.id, body);
    void refreshAll();
  };
  const d = c.drafts;
  const drafts = d
    ? [
        { label: "Invite note", text: d.note },
        { label: "Message", text: d.message },
        { label: "Follow-up", text: d.followup },
        ...(d.email ? [{ label: "Email", text: `Subject: ${d.email.subject}\n\n${d.email.body}` }] : []),
        { label: "Referral packet", text: d.packet },
        { label: "Thank-you", text: d.thanks },
      ]
    : [];
  const primaryLabel =
    c.stage === "drafted"
      ? c.email && d?.email
        ? "Email"
        : "Invite note"
      : c.stage === "connected"
        ? "Message"
        : c.stage === "messaged"
          ? "Follow-up"
          : c.stage === "replied"
            ? d?.packet
              ? "Referral packet"
              : "Thank-you"
            : c.stage === "referred"
              ? "Thank-you"
              : null;
  const primary = drafts.find(draft => draft.label === primaryLabel && draft.text);
  const otherDrafts = drafts.filter(draft => draft !== primary && draft.text);
  return (
    <div className="space-y-5 pb-4">
      <div className="flex flex-wrap items-center gap-2">
        <Select<Stage>
          aria-label="Where this contact stands"
          prefix="Stage"
          value={c.stage}
          options={STAGES.map(([value, label]) => ({ value, label }))}
          onValueChange={stage => void change({ op: "stage", stage, withNote: stage === "requested" && !!d?.note })}
        />
        {state.areas.length > 1 && (
          <Select
            aria-label="Facts the drafts use"
            prefix="Facts"
            value={c.area ?? ""}
            options={[{ value: "", label: "From the job" }, ...state.areas.map(a => ({ value: a, label: a }))]}
            onValueChange={area => void change({ op: "edit", area })}
          />
        )}
        {c.profile_url && (
          <Button size="sm" variant="ghost" icon={<ExternalLink />} asChild>
            <a href={c.profile_url} target="_blank" rel="noreferrer">
              Profile
            </a>
          </Button>
        )}
        {c.job && (
          <Button size="sm" variant="ghost" asChild>
            <a href={href("job", c.job.id)} className="inline-flex items-center gap-1.5">
              <span>{c.job.title}</span>
              {c.job.score !== null && <ScoreBadge value={c.job.score} />}
            </a>
          </Button>
        )}
        <span className="flex-1" />
        <Button
          size="sm"
          variant="danger-ghost"
          icon={<Trash2 />}
          onClick={() => {
            setRemoving(true);
          }}
        >
          Remove
        </Button>
      </div>
      {d ? (
        <div className="space-y-4">
          {primary ? <Draft label={primary.label} text={primary.text} /> : <p className="pane-caption">No draft for this stage.</p>}
          {otherDrafts.length > 0 && (
            <Disclosure summary="Other drafts">
              <div className="space-y-4 pt-2">
                {otherDrafts.map(draft => (
                  <Draft key={draft.label} label={draft.label} text={draft.text} />
                ))}
              </div>
            </Disclosure>
          )}
        </div>
      ) : (
        <p className="pane-caption">Drafts appear once profile/referral.yml is filled in.</p>
      )}
      <div className="grid gap-3 sm:grid-cols-2">
        <Field label="Email (for an email draft)">
          <Input
            value={email}
            onChange={e => {
              setEmail(e.target.value);
            }}
            onBlur={() => email !== (c.email ?? "") && void change({ op: "edit", email })}
          />
        </Field>
        <Field label="Notes">
          <Textarea
            rows={2}
            value={notes}
            onChange={e => {
              setNotes(e.target.value);
            }}
            onBlur={() => notes !== c.notes && void change({ op: "edit", notes })}
          />
        </Field>
      </div>
      <ConfirmDialog
        open={removing}
        onOpenChange={setRemoving}
        title={`Remove ${c.name}?`}
        description="Their stage and dates are deleted. Nothing was ever sent from here."
        confirm="Remove"
        danger
        onConfirm={() => void change({ op: "remove" })}
      />
    </div>
  );
}

function ContactRow({ c, state, open, onToggle }: { c: ReferralContact; state: ReferralsState; open: boolean; onToggle: () => void }) {
  const overdue = state.due.find(x => x.contactId === c.id)?.overdue;
  return (
    <div id={`contact-${c.id}`} className="scroll-mt-14">
      <ListRow
        role="button"
        tabIndex={0}
        aria-expanded={open}
        onClick={onToggle}
        onKeyDown={e => {
          if (e.key !== "Enter" && e.key !== " ") return;
          e.preventDefault();
          onToggle();
        }}
        className="cursor-pointer hover:bg-subtle"
        selected={open}
        lead={<CompanyMark name={c.company} />}
        title={c.name}
        secondary={
          <span className="inline-flex flex-wrap items-center gap-1.5">
            <span>{c.title ? `${c.title} · ${c.company}` : c.company}</span>
            {c.job?.score != null && <ScoreBadge value={c.job.score} />}
          </span>
        }
        gist={c.next.what}
        fact={
          <span className="flex items-center gap-1.5">
            <span className={cn(overdue && "font-medium text-warning-text")}>{overdue ? `Overdue · ${stageLabel(c.stage)}` : stageLabel(c.stage)}</span>
            <ChevronRight aria-hidden className={cn("size-3.5 text-fg-subtle transition-transform", open && "rotate-90")} />
          </span>
        }
      />
      {open && (
        <div className="border-b border-border px-(--list-x) pt-3">
          <ContactPanel c={c} state={state} />
        </div>
      )}
    </div>
  );
}

function AddContact({
  open,
  onOpenChange,
  seed,
}: {
  open: boolean;
  onOpenChange: (o: boolean) => void;
  seed: Partial<Record<string, string | number | null>>;
}) {
  const [form, setForm] = useState<Record<string, string>>({});
  const [relation, setRelation] = useState<Relation>("engineer");
  const [saving, setSaving] = useState(false);
  const value = (k: string) => form[k] ?? (seed[k] == null ? "" : String(seed[k]));
  const set = (k: string) => (e: { target: { value: string } }) => {
    setForm(f => ({ ...f, [k]: e.target.value }));
  };
  const save = async () => {
    setSaving(true);
    try {
      await api.addContact({
        name: value("name"),
        company: value("company"),
        title: value("title"),
        profileUrl: value("profileUrl"),
        email: value("email"),
        relation: form["relation"] ?? seed["relation"] ?? relation,
        jobId: seed["jobId"] ?? null,
      });
      void refreshAll();
      setForm({});
      onOpenChange(false);
    } finally {
      setSaving(false);
    }
  };
  const close = (nextOpen: boolean) => {
    if (!nextOpen) setForm({});
    onOpenChange(nextOpen);
  };
  return (
    <Dialog open={open} onOpenChange={close}>
      <DialogContent
        title="Add a contact"
        description="Someone you found on LinkedIn or elsewhere. Their drafts are built from profile/referral.yml."
        footer={
          <Button variant="primary" loading={saving} disabled={!value("name") || !value("company")} onClick={() => void save()}>
            Add
          </Button>
        }
      >
        <div className="grid gap-3 p-4">
          <Field label="Name">
            <Input autoFocus value={value("name")} onChange={set("name")} />
          </Field>
          <Field label="Company">
            <Input value={value("company")} onChange={set("company")} />
          </Field>
          <Field label="Their title">
            <Input value={value("title")} onChange={set("title")} />
          </Field>
          <Field label="Who they are to you">
            <Select<Relation>
              aria-label="Relation"
              value={(form["relation"] as Relation | undefined) ?? (seed["relation"] as Relation | undefined) ?? relation}
              options={RELATIONS.map(r => ({ value: r, label: `${r.charAt(0).toUpperCase()}${r.slice(1)}` }))}
              onValueChange={r => {
                setRelation(r);
                setForm(f => ({ ...f, relation: r }));
              }}
            />
          </Field>
          <Field label="LinkedIn profile URL">
            <Input value={value("profileUrl")} onChange={set("profileUrl")} placeholder="https://www.linkedin.com/in/…" />
          </Field>
          <Field label="Email (optional)">
            <Input value={value("email")} onChange={set("email")} />
          </Field>
        </div>
      </DialogContent>
    </Dialog>
  );
}

// The LinkedIn export the owner downloaded: a zip, or Connections.csv on its own.
function UploadExport() {
  const input = useRef<HTMLInputElement>(null);
  const [busy, setBusy] = useState(false);
  return (
    <>
      <input
        ref={input}
        type="file"
        accept=".zip,.csv"
        className="hidden"
        onChange={e => {
          const file = e.target.files?.[0];
          e.target.value = "";
          if (!file) return;
          setBusy(true);
          void api
            .importLinkedInExport(file)
            .then(r => {
              const network =
                r.connections !== null
                  ? `${r.connections} connections`
                  : r.keptNewer
                    ? "This export is older than your current connections snapshot, so the connections were not replaced"
                    : "No connections file";
              toast.success(`${network}, ${r.updates} contact update(s)`);
              void refreshAll();
            })
            .finally(() => {
              setBusy(false);
            });
        }}
      />
      <Button size="sm" icon={<Upload />} loading={busy} onClick={() => input.current?.click()}>
        Upload LinkedIn export
      </Button>
    </>
  );
}

function HiringTeam({ state, onAdd }: { state: ReferralsState; onAdd: (seed: Record<string, string | number | null>) => void }) {
  if (!state.hiringTeam.length) return null;
  return (
    <WorkspaceSection
      title="Check the hiring team"
      count={state.hiringTeam.length}
      description="Your best recent applications, Texas first. Open each on LinkedIn while signed in, look for Meet the hiring team, and add who you find: the app then writes to them by email."
    >
      <ListBody label="Applications">
        {state.hiringTeam.map(j => (
          <ListRow
            key={j.jobId}
            lead={<CompanyMark name={j.company} />}
            title={j.title}
            secondary={<span>{[j.company, j.location, `score ${j.score}`].filter(Boolean).join(" · ")}</span>}
            actions={
              <>
                <Button size="icon-sm" variant="ghost" aria-label="Open on LinkedIn in your browser" asChild>
                  <a href={j.linkedin} target="_blank" rel="noreferrer">
                    <ExternalLink />
                  </a>
                </Button>
                <Button
                  size="icon-sm"
                  variant="ghost"
                  aria-label="Add the hiring manager"
                  onClick={() => {
                    onAdd({ company: j.company, jobId: j.jobId, relation: "manager" });
                  }}
                >
                  <UserPlus />
                </Button>
              </>
            }
          />
        ))}
      </ListBody>
    </WorkspaceSection>
  );
}

function Suggestions({ state, onAdd }: { state: ReferralsState; onAdd: (seed: Record<string, string | number | null>) => void }) {
  if (!state.people.length && !state.companies.length) return null;
  return (
    <WorkspaceSection title="Suggested outreach">
      <div className="space-y-2">
        {state.people.length > 0 && (
          <ListBody label="People you know">
            {state.people.map(p => (
              <ListRow
                key={p.key}
                lead={<CompanyMark name={p.company} />}
                title={p.name}
                secondary={
                  <span>
                    {p.position && <span className="block">{p.position}</span>}
                    <span className="block">{p.company}</span>
                  </span>
                }
                gist={p.why}
                actions={
                  <>
                    {p.url && (
                      <Button size="icon-sm" variant="ghost" aria-label={`Open ${p.name}’s profile in your browser`} asChild>
                        <a href={p.url} target="_blank" rel="noreferrer">
                          <ExternalLink />
                        </a>
                      </Button>
                    )}
                    <Button
                      size="icon-sm"
                      variant="ghost"
                      aria-label={`Add ${p.name} as a contact`}
                      onClick={() => {
                        onAdd({ name: p.name, company: p.company, title: p.position, profileUrl: p.url, relation: "connection", jobId: p.jobId });
                      }}
                    >
                      <UserPlus />
                    </Button>
                  </>
                }
              />
            ))}
          </ListBody>
        )}
        {state.companies.map(co => (
          <div key={co.key} className="space-y-1 border-b border-border py-2 last:border-b-0 last:pb-0">
            <div className="flex flex-wrap items-center gap-2">
              <CompanyMark name={co.company} size="sm" />
              <span className="pane-body font-medium">{co.company}</span>
              <span className="flex-1" />
              <Button
                size="sm"
                variant="ghost"
                icon={<Plus />}
                aria-label={`Add contact at ${co.company}`}
                onClick={() => {
                  onAdd({ company: co.company, jobId: co.job?.id ?? null });
                }}
              >
                Add contact
              </Button>
            </div>
            {co.place && co.place !== "Anywhere" && <p className="pane-caption">{co.place}</p>}
            <div className="space-y-1">
              <p className="pane-caption">
                {co.kind === "watchlist"
                  ? "Ask about the team and upcoming roles."
                  : co.kind === "prep"
                    ? "In process · Ask about the team, not for a referral."
                    : co.kind === "applied"
                      ? "Applied"
                      : "Applying"}
              </p>
              {co.job && (
                <p className="pane-caption flex flex-wrap items-center gap-1.5">
                  <a className="text-accent-text hover:underline" href={href("job", co.job.id)}>
                    {co.job.title}
                  </a>
                  {co.job.score !== null && <ScoreBadge value={co.job.score} />}
                </p>
              )}
            </div>
            <div className="pane-caption flex flex-wrap gap-x-3 gap-y-1">
              {co.links.map(l => (
                <a key={l.url} className="text-accent-text hover:underline" href={l.url} target="_blank" rel="noreferrer">
                  {l.label}
                </a>
              ))}
              {co.careers && (
                <a className="text-accent-text hover:underline" href={co.careers} target="_blank" rel="noreferrer">
                  Careers page
                </a>
              )}
            </div>
          </div>
        ))}
      </div>
    </WorkspaceSection>
  );
}

type ReferralTab = "today" | "stats" | "contacts" | "tools";

export function ReferralsPage() {
  const { data: state, isLoading } = useReferrals();
  const [tab, setTab] = useState<ReferralTab>("today");
  const [openId, setOpenId] = useState<number | null>(null);
  const [adding, setAdding] = useState<Record<string, string | number | null> | null>(null);
  const [checking, setChecking] = useState(false);
  const [query, setQuery] = useState("");
  // A contact opened from Stats, brought into view once its row is there.
  const reveal = useRef<number | null>(null);
  useEffect(() => {
    if (reveal.current === null) return;
    document.getElementById(`contact-${reveal.current}`)?.scrollIntoView({ block: "start" });
    reveal.current = null;
  }, [tab]);
  const filter = query.trim().toLowerCase();
  const contacts = state?.contacts ?? [];
  const byId = new Map(contacts.map(c => [c.id, c]));
  const dueContacts = state?.due.flatMap(d => byId.get(d.contactId) ?? []) ?? [];
  const suggestionsCount = (state?.hiringTeam.length ?? 0) + (state?.people.length ?? 0) + (state?.companies.length ?? 0);
  const matches = (c: ReferralContact) => !filter || [c.name, c.company, c.title, c.email].some(value => value?.toLowerCase().includes(filter));
  const filteredContacts = contacts.filter(matches);
  const row = (c: ReferralContact) =>
    state && (
      <ContactRow
        key={c.id}
        c={c}
        state={state}
        open={openId === c.id}
        onToggle={() => {
          setOpenId(o => (o === c.id ? null : c.id));
        }}
      />
    );
  const activeTab: ReferralTab = filter ? "contacts" : tab;
  return (
    <Workspace
      loading={isLoading}
      bar={{
        title: "Referrals",
        count: contacts.length || undefined,
        noun: "contacts",
        tabs: (
          <Segments<ReferralTab>
            aria-label="Referrals view"
            value={activeTab}
            onValueChange={next => {
              if (next !== "contacts" && query) setQuery("");
              setTab(next);
            }}
            segments={[
              {
                value: "today",
                label: "Today",
                count: state ? dueContacts.length + suggestionsCount : undefined,
                tone: state?.due.some(d => d.overdue) ? "warning" : undefined,
              },
              { value: "stats", label: "Stats" },
              { value: "contacts", label: "Contacts", count: state ? contacts.length : undefined },
              { value: "tools", label: "LinkedIn & mail", tone: state?.linkedin.due ? "warning" : undefined },
            ]}
          />
        ),
        ...(contacts.length > 0 && {
          search: <SearchInput aria-label="Search contacts" placeholder="Search contacts" value={query} onValueChange={setQuery} />,
        }),
        actions: (
          <Button
            size="sm"
            variant="primary"
            icon={<Plus />}
            onClick={() => {
              setAdding({});
            }}
          >
            Add contact
          </Button>
        ),
      }}
      notice={
        state &&
        state.problems.length > 0 && (
          <ListNotice
            tone="warning"
            icon={<TriangleAlert />}
            action={
              <Button asChild size="sm" variant="link">
                <a href={href("profile", "referral.yml")}>Finish Referrals profile</a>
              </Button>
            }
          >
            Complete your Referrals profile to unlock message drafts.
          </ListNotice>
        )
      }
    >
      {!state ? (
        <SkeletonRows />
      ) : (
        <>
          <div className="grid gap-2 border-b border-border px-(--list-x) py-3 sm:grid-cols-2 sm:gap-4">
            <p className="pane-caption">Messages are never sent automatically. Copy a draft and send it yourself.</p>
            <div className="space-y-0.5 sm:text-right">
              <p className="pane-body">
                {state.notes.left} of {state.notes.perMonth} invite notes left this month
              </p>
              <p className="pane-caption">{state.notes.limit} characters each</p>
            </div>
          </div>
          {activeTab === "today" && (
            <>
              {dueContacts.length > 0 && (
                <WorkspaceSection title="Next steps due" count={dueContacts.length} flush>
                  <ListBody label="Due contacts">{dueContacts.map(row)}</ListBody>
                </WorkspaceSection>
              )}
              <HiringTeam state={state} onAdd={setAdding} />
              <Suggestions state={state} onAdd={setAdding} />
              {dueContacts.length === 0 && suggestionsCount === 0 && (
                <EmptyState
                  icon={<UserPlus />}
                  title="Nothing due today"
                  description={contacts.length ? "All active contacts are up to date." : "Add someone to track outreach and follow-ups."}
                  className="pt-20"
                />
              )}
            </>
          )}
          {activeTab === "stats" && (
            <ReferralStatsTab
              onOpen={id => {
                reveal.current = id;
                setOpenId(id);
                setTab("contacts");
              }}
            />
          )}
          {activeTab === "contacts" &&
            (filteredContacts.length > 0 ? (
              <ListBody label="Contacts">{filteredContacts.map(row)}</ListBody>
            ) : filter ? (
              <EmptyState title="No matching contacts" className="pt-20" />
            ) : (
              <EmptyState icon={<UserPlus />} title="No contacts yet" description="Add someone to track outreach and follow-ups." className="pt-20" />
            ))}
          {activeTab === "tools" && (
            <WorkspaceSection title="Outreach tools" className="border-b-0">
              <div className="space-y-4">
                <div className="space-y-2">
                  <div className="space-y-1">
                    <p className="pane-caption">
                      {state.linkedin.lastExportOn
                        ? `Last LinkedIn export: ${state.linkedin.lastExportOn}`
                        : "Import LinkedIn connections, invitations, and replies from your data export."}
                    </p>
                    {state.linkedin.due && <p className="pane-caption text-warning-text">A fresh export is due.</p>}
                    {state.linkedin.connections > 0 && <p className="pane-caption">{state.linkedin.connections.toLocaleString()} connections</p>}
                  </div>
                  <div className="flex flex-wrap items-center gap-2">
                    <UploadExport />
                    <Button size="sm" variant="ghost" icon={<ExternalLink />} asChild>
                      <a href={state.linkedin.exportUrl} target="_blank" rel="noreferrer">
                        Request export on LinkedIn
                      </a>
                    </Button>
                    {state.mail.connected && (
                      <Button
                        size="sm"
                        icon={<Mail />}
                        loading={checking}
                        onClick={() => {
                          setChecking(true);
                          void api
                            .checkReferralMail()
                            .then(r => {
                              toast.success(`${r.checked} contact(s) checked, ${r.updates} update(s)`);
                              void refreshAll();
                            })
                            .finally(() => {
                              setChecking(false);
                            });
                        }}
                      >
                        Check mail
                      </Button>
                    )}
                  </div>
                </div>
              </div>
            </WorkspaceSection>
          )}
        </>
      )}
      <AddContact
        open={adding !== null}
        onOpenChange={o => {
          if (!o) setAdding(null);
        }}
        seed={adding ?? {}}
      />
    </Workspace>
  );
}
