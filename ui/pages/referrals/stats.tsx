// The Stats tab: everyone the owner wrote to on LinkedIn or by cold email, how far each got, and what is not
// known yet (src/referral-stats.ts). It only reads.
import { ChartColumn, ChevronRight, TriangleAlert, X } from "lucide-react";
import { useId, useRef, useState, type CSSProperties, type KeyboardEvent, type PointerEvent, type ReactNode } from "react";
import type { ReferralCompanyStats, ReferralGroup, ReferralGroups, ReferralPersonRow, ReferralPersonStatus, ReferralStats } from "../../../src/api-types";
import { Button, EmptyState, Select, SkeletonRows, Tooltip, WorkspaceSection } from "../../components/ui";
import { useReferralStats } from "../../lib/api";
import { cn } from "../../lib/cn";
import { date, num, plural } from "../../lib/format";
import { useWidth } from "../../lib/media";

// The groups in stacking order. What nobody has checked is hatched, so it reads apart without colour.
const GROUPS: readonly (readonly [key: ReferralGroup, label: string, fill: string, bg: string])[] = [
  ["accepted", "Accepted", "fill-chart-1", "bg-chart-1"],
  ["declined", "Declined", "fill-chart-2", "bg-chart-2"],
  ["noAnswer", "No answer yet", "fill-chart-3", "bg-chart-3"],
  ["notChecked", "Not checked yet", "", "text-fg-subtle"],
];
const HATCH: CSSProperties = { backgroundImage: "repeating-linear-gradient(135deg, currentColor 0 1.5px, transparent 1.5px 5px)" };
// Declines are rare and LinkedIn does not report them, so the group is named only when there is one.
const groupsIn = (g: ReferralGroups) => GROUPS.filter(([key]) => key !== "declined" || g.declined > 0);

const STATUS: Record<ReferralPersonStatus, string> = {
  referred: "Referred you",
  replied: "Replied",
  messaged: "Connected, messaged",
  accepted: "Accepted",
  followed_up: "Followed up, no reply yet",
  no_answer: "No answer yet",
  not_checked: "Not checked yet",
  declined: "Declined",
  no_response: "No response",
  closed: "Closed",
};
const STATUSES = Object.keys(STATUS) as ReferralPersonStatus[];
const CHANNEL = { linkedin: "LinkedIn", email: "Cold email" } as const;

// A stored day is a calendar day, not a moment: read as local midnight so it never shows as the day before.
const dayText = (d: string) => date(new Date(Number(d.slice(0, 4)), Number(d.slice(5, 7)) - 1, Number(d.slice(8, 10))).getTime());
const share = (part: number, whole: number, of: string) => (whole ? `${Math.round((part / whole) * 100)}% of ${num(whole)} ${of}` : "");
// The acceptance rate, out of the invites the last check covered only.
function acceptance({ acceptedCovered, covered }: ReferralStats["linkedin"]) {
  return covered ? `${Math.round((acceptedCovered / covered) * 100)}%, ${num(acceptedCovered)} of ${num(covered)} checked` : "– not checked yet";
}
const groupText = (g: ReferralGroups) =>
  GROUPS.filter(([key]) => g[key] > 0)
    .map(([key, label]) => `${num(g[key])} ${label.toLowerCase()}`)
    .join(", ");

function Swatch({ group }: { group: ReferralGroup }) {
  const bg = GROUPS.find(([key]) => key === group)?.[3];
  return <span aria-hidden className={cn("inline-block size-2.5 shrink-0 rounded-xs", bg)} style={group === "notChecked" ? HATCH : undefined} />;
}

function Legend({ groups }: { groups: ReferralGroups }) {
  return (
    <ul className="mb-3 flex flex-wrap gap-x-4 gap-y-1 text-xs text-fg-muted">
      {groupsIn(groups).map(([key, label]) => (
        <li key={key} className="inline-flex items-center gap-1.5">
          <Swatch group={key} />
          <span>{label}</span>
          <span className="tabular font-medium text-fg">{num(groups[key])}</span>
        </li>
      ))}
    </ul>
  );
}

function Breakdown({ title, groups }: { title: string; groups: ReferralGroups }) {
  return (
    <span className="block">
      <span className="block text-fg-muted">{title}</span>
      {GROUPS.filter(([key]) => groups[key] > 0).map(([key, label]) => (
        <span key={key} className="flex items-center gap-1.5">
          <Swatch group={key} />
          <span className="tabular font-semibold text-fg">{num(groups[key])}</span> {label.toLowerCase()}
        </span>
      ))}
    </span>
  );
}

// ---- figures

function Figures({ title, items }: { title: string; items: readonly { label: string; value: string; hint?: string | undefined }[] }) {
  return (
    <section className="@container border-b border-border px-(--list-x) py-4">
      <h2 className="pane-heading text-fg">{title}</h2>
      <dl className="mt-3 grid grid-cols-2 gap-4 @lg:grid-cols-3 @4xl:grid-cols-6">
        {items.map(i => (
          <div key={i.label} className="min-w-0">
            <dt className="text-sm text-fg-muted">{i.label}</dt>
            <dd className="mt-0.5 text-2xl font-semibold text-fg">{i.value}</dd>
            {i.hint && <dd className="mt-0.5 text-xs text-fg-muted">{i.hint}</dd>}
          </div>
        ))}
      </dl>
    </section>
  );
}

function LinkedInFigures({ linkedin: l, checkedOn }: { linkedin: ReferralStats["linkedin"]; checkedOn: string | null }) {
  const already = (n: number) => (n ? `${num(n)} already a connection` : undefined);
  const unknown = !l.covered && !l.accepted;
  return (
    <Figures
      title="LinkedIn"
      items={[
        { label: "Invites sent", value: num(l.invites) },
        { label: "Accepted", value: unknown ? "–" : num(l.accepted), hint: unknown ? "Not checked yet" : acceptance(l) },
        { label: "Messaged", value: num(l.messaged + l.known.messaged), hint: already(l.known.messaged) },
        { label: "Replied", value: num(l.replied + l.known.replied), hint: already(l.known.replied) },
        { label: "Referred you", value: num(l.referred + l.known.referred), hint: already(l.known.referred) },
        {
          label: "Answers last checked",
          value: checkedOn ? dayText(checkedOn) : "Never",
          hint: l.groups.notChecked ? `${plural(l.groups.notChecked, "invite")} not checked yet` : undefined,
        },
      ]}
    />
  );
}

function EmailFigures({ email: e }: { email: ReferralStats["email"] }) {
  return (
    <Figures
      title="Cold emails"
      items={[
        { label: "Sent", value: num(e.sent), hint: e.followedUp ? `${num(e.followedUp)} followed up` : undefined },
        { label: "Replied", value: e.sent ? num(e.replied) : "–", hint: share(e.replied, e.sent, "sent") || "None sent yet" },
      ]}
    />
  );
}

// ---- the LinkedIn funnel

function LinkedInFunnel({ linkedin: l }: { linkedin: ReferralStats["linkedin"] }) {
  const unknown = !l.covered && !l.accepted;
  const steps = [
    { label: "Invites sent", n: l.invites, value: num(l.invites), hint: "" },
    { label: "Accepted", n: l.accepted, value: unknown ? "–" : num(l.accepted), hint: unknown ? "not checked yet" : acceptance(l) },
    { label: "Messaged", n: l.messaged, value: num(l.messaged), hint: share(l.messaged, l.accepted, "accepted") },
    { label: "Replied", n: l.replied, value: num(l.replied), hint: share(l.replied, l.messaged, "messaged") },
    { label: "Referred you", n: l.referred, value: num(l.referred), hint: share(l.referred, l.replied, "replied") },
  ];
  return (
    <WorkspaceSection
      title="From invite to referral"
      description={`People you invited on LinkedIn.${l.known.messaged ? ` ${num(l.known.messaged)} messaged as existing connections not included.` : ""}`}
    >
      <ol className="space-y-3">
        {steps.map(({ label, n, value, hint }) => (
          <li key={label}>
            <Tooltip content={`${label}: ${value}${hint && ` (${hint})`}`}>
              <div>
                <div className="flex items-baseline justify-between gap-3 text-sm">
                  <span className="text-fg-muted">{label}</span>
                  <span className="tabular text-right">
                    <span className="font-medium text-fg">{value}</span>
                    {hint && <span className="text-xs text-fg-muted"> {hint}</span>}
                  </span>
                </div>
                <div className="mt-1 h-3 rounded-sm bg-muted">
                  {n > 0 && <div className="h-full min-w-0.5 rounded-r-sm bg-chart-1" style={{ width: `${(n / l.invites) * 100}%` }} />}
                </div>
              </div>
            </Tooltip>
          </li>
        ))}
      </ol>
    </WorkspaceSection>
  );
}

// ---- invites per week

const HEIGHT = 200,
  TOP = 20,
  BOTTOM = 26,
  LEFT = 28,
  GAP = 2,
  MAX_WEEKS = 26;

// Whole-number gridlines from 0 to at least `max`.
function ticks(max: number) {
  const raw = Math.max(1, max / 4),
    mag = 10 ** Math.floor(Math.log10(raw)),
    step = [1, 2, 5, 10].map(m => m * mag).find(s => s >= raw) ?? raw;
  return Array.from({ length: Math.ceil(Math.max(1, max) / step) + 1 }, (_, i) => i * step);
}
// One segment of a column; the top one has rounded shoulders.
function segment(x: number, y: number, w: number, h: number, round: boolean) {
  const r = round ? Math.min(4, w / 2, h) : 0;
  return `M${x},${y + h}V${y + r}Q${x},${y} ${x + r},${y}H${x + w - r}Q${x + w},${y} ${x + w},${y + r}V${y + h}Z`;
}

function WeekChart({ weeks }: { weeks: ReferralStats["linkedin"]["weeks"] }) {
  const [ref, width] = useWidth();
  const [active, setActive] = useState<number | null>(null);
  const hatch = useId();
  const grid = ticks(Math.max(...weeks.map(w => w.sent))),
    top = grid.at(-1) ?? 1;
  const plotH = HEIGHT - TOP - BOTTOM,
    slot = Math.max(1, width - LEFT) / weeks.length,
    barW = Math.max(3, Math.min(24, slot * 0.62));
  const mid = (i: number) => LEFT + (i + 0.5) * slot,
    y = (v: number) => TOP + plotH - (v / top) * plotH;
  // As many week labels as fit, counted back from the last week.
  const every = Math.ceil(56 / slot);

  const onPoint = (ev: PointerEvent<SVGSVGElement>) => {
    const i = Math.floor((ev.clientX - ev.currentTarget.getBoundingClientRect().left - LEFT) / slot);
    setActive(i >= 0 && i < weeks.length ? i : null);
  };
  const onKey = (ev: KeyboardEvent<SVGSVGElement>) => {
    if (ev.key !== "ArrowLeft" && ev.key !== "ArrowRight") return;
    ev.preventDefault();
    setActive(Math.max(0, Math.min(weeks.length - 1, (active ?? weeks.length) + (ev.key === "ArrowLeft" ? -1 : 1))));
  };
  const tip = active === null ? undefined : weeks[active];
  const summary = weeks
    .filter(w => w.sent)
    .map(w => `Week of ${dayText(w.week)}: ${num(w.sent)}, ${groupText(w)}.`)
    .join(" ");

  return (
    <div ref={ref} className="relative">
      {width > 0 ? (
        <svg
          width={width}
          height={HEIGHT}
          role="img"
          tabIndex={0}
          aria-label={`Invites sent per week. ${summary} Use the arrow keys to read each week.`}
          className="block touch-pan-y rounded-sm outline-none focus-visible:ring-2 focus-visible:ring-accent/50 focus-visible:ring-offset-2 focus-visible:ring-offset-surface"
          onPointerMove={onPoint}
          onPointerDown={onPoint}
          onPointerLeave={() => {
            setActive(null);
          }}
          onKeyDown={onKey}
          onFocus={ev => {
            if (ev.currentTarget.matches(":focus-visible")) setActive(weeks.length - 1);
          }}
          onBlur={() => {
            setActive(null);
          }}
        >
          <defs>
            <pattern id={hatch} width={5} height={5} patternUnits="userSpaceOnUse" patternTransform="rotate(45)">
              <rect width={1.5} height={5} className="fill-fg-subtle" />
            </pattern>
          </defs>
          {grid.map(t => (
            <g key={t}>
              <line x1={LEFT} x2={width} y1={y(t)} y2={y(t)} className="stroke-border" strokeWidth={1} shapeRendering="crispEdges" />
              <text x={0} y={y(t)} dy="0.32em" className="tabular fill-fg-subtle text-xs">
                {num(t)}
              </text>
            </g>
          ))}
          {weeks.map((w, i) => {
            const parts = GROUPS.filter(([key]) => w[key] > 0);
            return (
              <g key={w.week} className={cn("transition-opacity duration-100", active !== null && active !== i && "opacity-40")}>
                {parts.map(([key, , fill], n) => {
                  const below = parts.slice(0, n).reduce((sum, [k]) => sum + w[k], 0);
                  const upper = y(below + w[key]);
                  return (
                    <path
                      key={key}
                      d={segment(mid(i) - barW / 2, upper, barW, Math.max(1, y(below) - (n ? GAP : 0) - upper), n === parts.length - 1)}
                      className={fill || undefined}
                      fill={key === "notChecked" ? `url(#${hatch})` : undefined}
                    />
                  );
                })}
                {w.sent > 0 && slot >= 18 && (
                  <text x={mid(i)} y={y(w.sent) - 6} textAnchor="middle" className="tabular fill-fg text-xs font-medium">
                    {num(w.sent)}
                  </text>
                )}
              </g>
            );
          })}
          {weeks.map((w, i) => {
            const edge = width - mid(i) < 24;
            if ((weeks.length - 1 - i) % every || mid(i) < 20) return null;
            return (
              <text
                key={w.week}
                x={edge ? width : mid(i)}
                y={HEIGHT - 6}
                textAnchor={edge ? "end" : "middle"}
                className={cn("text-xs", active === i ? "fill-fg" : "fill-fg-subtle")}
              >
                {dayText(w.week)}
              </text>
            );
          })}
        </svg>
      ) : (
        <div style={{ height: HEIGHT }} />
      )}
      {tip && active !== null && (
        <div
          role="status"
          className="pointer-events-none absolute top-3 z-10 rounded-md border border-border bg-surface px-2.5 py-1.5 text-xs whitespace-nowrap shadow-md"
          style={mid(active) < width / 2 ? { left: mid(active) + barW / 2 + 8 } : { right: width - mid(active) + barW / 2 + 8 }}
        >
          <Breakdown title={`Week of ${dayText(tip.week)}: ${tip.sent ? plural(tip.sent, "invite") : "no invites"}`} groups={tip} />
        </div>
      )}
    </div>
  );
}

function Weeks({ linkedin: l }: { linkedin: ReferralStats["linkedin"] }) {
  const weeks = l.weeks.slice(-MAX_WEEKS);
  const total = (key: ReferralGroup) => weeks.reduce((sum, w) => sum + w[key], 0);
  const shown = { accepted: total("accepted"), declined: total("declined"), noAnswer: total("noAnswer"), notChecked: total("notChecked") };
  const facts = [
    "Each week starts on the Monday shown.",
    l.weeks.length > MAX_WEEKS && `The last ${MAX_WEEKS} weeks.`,
    l.undated > 0 && `${plural(l.undated, "invite")} with no recorded day not shown.`,
  ].filter(Boolean);
  return (
    <WorkspaceSection title="Invites sent per week" description={facts.join(" ")}>
      {weeks.length > 0 && (
        <>
          <Legend groups={shown} />
          <WeekChart weeks={weeks} />
        </>
      )}
    </WorkspaceSection>
  );
}

// ---- by company

const TOP_COMPANIES = 15;

const companyText = (c: ReferralCompanyStats) =>
  [
    c.invites > 0 && `${plural(c.invites, "invite")}: ${groupText(c)}`,
    c.messagedKnown > 0 && `${plural(c.messagedKnown, "connection")} messaged`,
    c.emails > 0 && `${plural(c.emails, "cold email")}${c.emailReplies ? `, ${num(c.emailReplies)} replied` : ""}`,
  ].filter(s => s !== false);

function Companies({
  companies,
  groups,
  selected,
  onSelect,
}: {
  companies: readonly ReferralCompanyStats[];
  groups: ReferralGroups;
  selected: string;
  onSelect: (key: string) => void;
}) {
  const [all, setAll] = useState(false);
  const shown = all ? companies : companies.slice(0, TOP_COMPANIES);
  const most = Math.max(0, ...companies.map(c => c.invites));
  return (
    <WorkspaceSection
      title="By company"
      count={companies.length}
      description={`Most people contacted first.${most ? " Bars show LinkedIn invites." : ""} Choose a company to see its people below.`}
    >
      {most > 0 && <Legend groups={groups} />}
      <ul className="-mx-2">
        {shown.map(c => (
          <li key={c.key}>
            <Tooltip content={c.invites > 0 && <Breakdown title={`${c.company}: ${plural(c.invites, "invite")}`} groups={c} />}>
              <button
                type="button"
                aria-pressed={selected === c.key}
                onClick={() => {
                  onSelect(selected === c.key ? "" : c.key);
                }}
                className={cn(
                  "grid w-full gap-x-4 gap-y-1 rounded-md px-2 py-2 text-left outline-none hover:bg-subtle focus-visible:ring-2 focus-visible:ring-accent/50 sm:grid-cols-[minmax(0,12rem)_minmax(0,1fr)]",
                  selected === c.key && "bg-muted hover:bg-muted",
                )}
              >
                <span className="min-w-0 text-sm font-medium wrap-anywhere text-fg">{c.company}</span>
                <span className="min-w-0">
                  {c.invites > 0 && (
                    <span className="my-1 flex h-3 gap-0.5" style={{ width: `${(c.invites / most) * 100}%` }}>
                      {GROUPS.filter(([key]) => c[key] > 0).map(([key, , , bg]) => (
                        <span
                          key={key}
                          className={cn("h-full min-w-0.5 last:rounded-r-sm", bg)}
                          style={{ flex: `${c[key]} 1 0%`, ...(key === "notChecked" && HATCH) }}
                        />
                      ))}
                    </span>
                  )}
                  {companyText(c).map(line => (
                    <span key={line} className="block text-xs text-fg-muted">
                      {line}
                    </span>
                  ))}
                </span>
              </button>
            </Tooltip>
          </li>
        ))}
      </ul>
      {companies.length > TOP_COMPANIES && (
        <Button
          size="sm"
          variant="ghost"
          className="mt-2"
          onClick={() => {
            setAll(a => !a);
          }}
        >
          {all ? `Show the top ${TOP_COMPANIES}` : `Show all ${num(companies.length)}`}
        </Button>
      )}
    </WorkspaceSection>
  );
}

// ---- people

const FIRST_PEOPLE = 50;
type Channel = ReferralPersonRow["channel"];

// A table from md up; below it each person is a block that names each fact.
function Cell({ label, children, className }: { label: string; children: ReactNode; className?: string }) {
  return (
    <td className={cn("block py-0.5 align-top wrap-anywhere md:table-cell md:py-2.5 md:pr-4", className)}>
      <span className="mr-2 text-fg-muted md:hidden">{label}</span>
      {children}
    </td>
  );
}

function PersonRow({ p, onOpen }: { p: ReferralPersonRow; onOpen: (contactId: number) => void }) {
  const id = p.contactId;
  const open = () => {
    if (id !== null) onOpen(id);
  };
  return (
    <tr
      onClick={open}
      className={cn("relative block border-b border-border py-2.5 pr-10 md:table-row md:py-0 md:pr-0", id !== null && "cursor-pointer hover:bg-subtle")}
    >
      <td className="block font-medium wrap-anywhere text-fg md:table-cell md:py-2.5 md:pr-4 md:align-top">
        {p.url && /^https?:\/\//i.test(p.url) ? (
          <a
            href={p.url}
            target="_blank"
            rel="noreferrer"
            className="text-accent-text hover:underline"
            onClick={e => {
              e.stopPropagation();
            }}
          >
            {p.name}
          </a>
        ) : (
          p.name
        )}
        {p.title && <span className="block font-normal text-fg-muted">{p.title}</span>}
      </td>
      <Cell label="Company">{p.company}</Cell>
      <Cell label="Channel">{CHANNEL[p.channel]}</Cell>
      <Cell label="Sent" className="md:whitespace-nowrap">
        {p.sentOn ? dayText(p.sentOn) : "Not recorded"}
      </Cell>
      <Cell label="Status">{STATUS[p.status]}</Cell>
      <Cell label="Answered" className="md:whitespace-nowrap">
        {p.answeredOn ? dayText(p.answeredOn) : "–"}
      </Cell>
      <td className="absolute top-2 right-0 md:static md:table-cell md:w-10 md:py-1.5">
        {id !== null && (
          <Button
            size="icon-sm"
            variant="ghost"
            aria-label={`Open ${p.name} in Contacts`}
            onClick={e => {
              e.stopPropagation();
              open();
            }}
          >
            <ChevronRight />
          </Button>
        )}
      </td>
    </tr>
  );
}

function People({
  people,
  companies,
  company,
  onCompany,
  onOpen,
}: {
  people: readonly ReferralPersonRow[];
  companies: readonly ReferralCompanyStats[];
  company: string;
  onCompany: (key: string) => void;
  onOpen: (contactId: number) => void;
}) {
  const [channel, setChannel] = useState<Channel | "all">("all");
  const [status, setStatus] = useState<ReferralPersonStatus | "all">("all");
  const [sort, setSort] = useState<"newest" | "oldest">("newest");
  const [all, setAll] = useState(false);
  const found = people.filter(
    p => (!company || p.companyKey === company) && (channel === "all" || p.channel === channel) && (status === "all" || p.status === status),
  );
  // They arrive last sent first; those with no recorded day stay at the end either way.
  const sorted = sort === "newest" ? found : [...found.filter(p => p.sentOn).reverse(), ...found.filter(p => !p.sentOn)];
  const shown = all ? sorted : sorted.slice(0, FIRST_PEOPLE);
  const statuses = STATUSES.filter(s => s === status || people.some(p => p.status === s));
  const names = [...companies].sort((a, b) => a.company.localeCompare(b.company));
  return (
    <WorkspaceSection title="People" count={found.length} className="border-b-0">
      <div className="mb-3 flex flex-wrap items-center gap-2">
        <Select
          aria-label="Company"
          prefix="Company"
          value={company ? `=${company}` : "all"}
          options={[{ value: "all", label: "All" }, ...names.map(c => ({ value: `=${c.key}`, label: c.company }))]}
          onValueChange={v => {
            onCompany(v === "all" ? "" : v.slice(1));
          }}
        />
        <Select
          aria-label="Channel"
          prefix="Channel"
          value={channel}
          options={[
            { value: "all", label: "All" },
            { value: "linkedin", label: CHANNEL.linkedin },
            { value: "email", label: CHANNEL.email },
          ]}
          onValueChange={setChannel}
        />
        <Select
          aria-label="Status"
          prefix="Status"
          value={status}
          options={[{ value: "all", label: "All" }, ...statuses.map(s => ({ value: s, label: STATUS[s] }))]}
          onValueChange={setStatus}
        />
        <Select
          aria-label="Sort by sent day"
          prefix="Sent"
          value={sort}
          options={[
            { value: "newest", label: "Newest first" },
            { value: "oldest", label: "Oldest first" },
          ]}
          onValueChange={setSort}
        />
        {(company || channel !== "all" || status !== "all") && (
          <Button
            size="sm"
            variant="ghost"
            icon={<X />}
            onClick={() => {
              onCompany("");
              setChannel("all");
              setStatus("all");
            }}
          >
            Clear filters
          </Button>
        )}
      </div>
      {found.length === 0 ? (
        <EmptyState size="sm" title="Nobody matches these filters" />
      ) : (
        <table className="block w-full text-left text-sm md:table">
          <thead className="hidden text-xs text-fg-muted md:table-header-group">
            <tr className="border-b border-border">
              {["Name", "Company", "Channel", "Sent", "Status", "Answered"].map(h => (
                <th
                  key={h}
                  scope="col"
                  className="py-2 pr-4 font-medium"
                  aria-sort={h === "Sent" ? (sort === "newest" ? "descending" : "ascending") : undefined}
                >
                  {h}
                </th>
              ))}
              <th scope="col">
                <span className="sr-only">Open in Contacts</span>
              </th>
            </tr>
          </thead>
          <tbody className="block md:table-row-group">
            {shown.map(p => (
              <PersonRow key={p.key} p={p} onOpen={onOpen} />
            ))}
          </tbody>
        </table>
      )}
      {sorted.length > shown.length && (
        <Button
          size="sm"
          variant="ghost"
          className="mt-2"
          onClick={() => {
            setAll(true);
          }}
        >
          Show all {num(sorted.length)}
        </Button>
      )}
    </WorkspaceSection>
  );
}

export function StatsView({ stats, onOpen }: { stats: ReferralStats; onOpen: (contactId: number) => void }) {
  const [company, setCompany] = useState("");
  const table = useRef<HTMLDivElement>(null);
  if (!stats.people.length)
    return (
      <EmptyState
        icon={<ChartColumn />}
        title="No outreach yet"
        description="Invites and cold emails show here once they are marked sent. Drafts are not counted."
        className="pt-20"
      />
    );
  return (
    <>
      <LinkedInFigures linkedin={stats.linkedin} checkedOn={stats.checkedOn} />
      <EmailFigures email={stats.email} />
      {stats.linkedin.invites > 0 && (
        <>
          <LinkedInFunnel linkedin={stats.linkedin} />
          <Weeks linkedin={stats.linkedin} />
        </>
      )}
      <Companies
        companies={stats.companies}
        groups={stats.linkedin.groups}
        selected={company}
        onSelect={key => {
          setCompany(key);
          if (key) table.current?.scrollIntoView({ block: "start" });
        }}
      />
      <div ref={table} className="scroll-mt-14">
        <People people={stats.people} companies={stats.companies} company={company} onCompany={setCompany} onOpen={onOpen} />
      </div>
    </>
  );
}

export function ReferralStatsTab({ onOpen }: { onOpen: (contactId: number) => void }) {
  const { data, isError } = useReferralStats();
  if (data) return <StatsView stats={data} onOpen={onOpen} />;
  return isError ? <EmptyState icon={<TriangleAlert />} title="Couldn’t load the stats" className="pt-20" /> : <SkeletonRows />;
}
