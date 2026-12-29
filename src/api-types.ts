import type { Blocker, ListedBlocker } from "./blockers";
import type { BoardJob, EventRow, Job, StatusChange } from "./db";
import type { DigestStatus } from "./digest";
import type { ModelStage } from "./config";
import type { ModelCatalog } from "./models";
import type { ImportState } from "./resume-import";
import type { StockResume } from "./resume";
import type { FillCheckpoint, Gate, QuestionGroup } from "./questions";
import type { InterviewPrep } from "./interview";
import type { Lead, Person } from "./leads";
import type { NextStep, Step } from "./steps";
import type { Drafts } from "./referral-drafts";
import type { ContactStep, PickKind } from "./referral-plan";
import type { Contact } from "./referrals";

export type ListedJob = BoardJob & { opened_at: number; is_new: boolean; next: NextStep | null };

export type Highlight = Omit<EventRow, "worker"> & { company: string | null; title: string | null };

export interface AppState {
  jobs: ListedJob[];
  counts: Record<string, number>;
  quiet: number;
  quietDays: number;
  questionGroups: QuestionGroup[];
  digest: DigestStatus;
  events: EventRow[];
  highlights: Highlight[];
  gmail: { connected: boolean; address: string | null; reconnect?: string };
  profileProblems: string[];
  running: { scan: boolean; track: boolean };
  lastScan: string | null;
  scanMinutes: number;
  boards: number;
  lastTrack: string | null;
  approval: "auto" | "gated";
  targets: { holdBack: boolean; describe: string };
  autoApply: {
    enabled: boolean;
    minScore: number;
    allowConcerns: boolean;
    perDay: number;
    perEmployer: number | null;
    cooldownDays: number;
    approvedToday: number;
  };
  applyPerDay: number;
  thresholds: { practice: number; real: number } | null;
  vncUrl: string | null;
  browsers: string[];
  redirectUri: string;
  mailbox: string | null;
  profileFiles: string[];
  setupRemaining: number;
}

export interface JobDetail extends Job {
  opened_at: number;
  is_new: boolean;
  newDays: number; // how many days a posting counts as new
  events: Pick<EventRow, "worker" | "kind" | "message" | "at">[];
  history: StatusChange[];
  sources: { url: string; source: string; location: string | null }[];
  siblings: Pick<Job, "id" | "title" | "status">[];
  steps: Step[];
  blockers: Blocker[];
  next: NextStep | null;
  gate: Gate | null;
  checkpoint: FillCheckpoint | null;
  browserReserved: boolean;
  manualBrowserReserved: boolean;
  submissionAmbiguous: boolean;
  recoveryMode: "verify" | "fill" | null;
  interviewPrep: InterviewPrep | null; // the story bank and a prep note, once the employer moves it on
  vncUrl: string | null;
  hasPdf: boolean;
  resumeFrozen: boolean;
  pdfName: string;
  diff: string;
}

export interface AnswerResult {
  ok: true;
  jobIds: number[];
}

export interface DigestResult {
  sent: boolean;
  groups: number;
  messageId?: string;
  reason?: string;
}

export interface BlockersResult {
  blockers: ListedBlocker[];
}

export interface Attention {
  review: number;
  applications?: number;
  questions: number;
  confirmSubmit: number;
  manual: number;
  coverLetter: number;
  ambiguous: number;
  failed: number;
  blocked: number;
  total: number;
}

export type Summary = Omit<AppState, "jobs" | "events" | "highlights" | "questionGroups"> & { attention: Attention };

export type { ListGroup, ListResult, ListRow, ListView } from "./listing";
export type { Reason } from "./reasons";

export interface ActivityItem {
  id: number;
  job_id: number | null;
  worker: string | null;
  kind: string;
  message: string;
  at: string;
  company: string | null;
  title: string | null;
}
export interface ActivityResult {
  items: ActivityItem[];
  next: number | null;
}

export type { Stats } from "./stats";

export type { SetupCheck, SetupResult, SetupStep, SetupStepId } from "./setup";
export type { CatalogModel, ModelCatalog } from "./models";
export type { ModelStage } from "./config";

export interface ModelsResult {
  catalog: ModelCatalog;
  stages: Record<ModelStage, string | null>;
  localConfig: string;
}

export interface SettingsResult {
  values: Record<string, unknown>;
  local: unknown;
  pending: string[];
  restart: string[];
  localConfig: string;
}

export interface ResumeState {
  stock: StockResume;
  import: ImportState & { steps: { message: string; at: string }[] };
  notes: { example: boolean; empty: boolean };
  pdfName: string;
  main: string;
  limits: { files: number; bytes: number };
}

// GET /api/referrals: the referral outreach page (src/outreach.ts). The daily list names contacts, connections
// and employers; every draft is built from profile/referral.yml.
export interface ReferralJob {
  id: number;
  title: string;
  company: string;
  url: string;
  status: Job["status"];
  score: number | null;
}
export type ReferralContact = Contact & {
  job: ReferralJob | null;
  next: ContactStep;
  area: string | null; // the facts its drafts use
  drafts: Drafts | null; // null while referral.yml is not filled in
};
export interface ReferralsState {
  day: string;
  problems: string[]; // what in referral.yml stops drafting
  due: { contactId: number; overdue: boolean }[];
  people: { key: string; name: string; url: string | null; position: string; company: string; why: string; jobId: number | null }[];
  companies: {
    key: string;
    company: string;
    kind: PickKind;
    place: string | null;
    why: string;
    job: ReferralJob | null;
    careers: string | null;
    links: { label: string; url: string }[];
  }[];
  peopleTotal: number;
  // Recent high-scoring applications, Texas first, whose posting's "Meet the hiring team" the owner checks
  // on LinkedIn while signed in; the app never opens LinkedIn itself.
  hiringTeam: { jobId: number; company: string; title: string; location: string | null; score: number; linkedin: string }[];
  contacts: ReferralContact[];
  notes: { left: number; perMonth: number; limit: number };
  linkedin: { lastExportOn: string | null; file: string | null; connections: number; due: boolean; exportUrl: string };
  mail: { connected: boolean; checkedAt: string | null };
  areas: string[];
}
export interface ReferralImportResult {
  connections: number | null; // null: the upload had no Connections.csv, or keptNewer
  updates: number;
  keptNewer?: true; // its Connections.csv was not read: the stored network comes from a newer export
}
// GET /api/referrals/stats: everyone written to, on LinkedIn and by cold email (src/referral-stats.ts).
// What is known of an invite. declined: the owner recorded a no before any acceptance. noAnswer: sent by the
// day the answers were last checked, and nothing came. notChecked: sent after that day, or never checked.
export type ReferralGroup = "accepted" | "declined" | "noAnswer" | "notChecked";
export type ReferralGroups = Record<ReferralGroup, number>;
export type ReferralPersonStatus =
  "not_checked" | "no_answer" | "accepted" | "messaged" | "followed_up" | "replied" | "referred" | "declined" | "no_response" | "closed";
export type ReferralCompanyStats = ReferralGroups & {
  key: string;
  company: string;
  people: number; // everyone contacted there, on either channel
  invites: number; // the four groups together
  messagedKnown: number; // people messaged who were connections already
  emails: number;
  emailReplies: number;
};
export interface ReferralPersonRow {
  key: string;
  contactId: number | null; // null: a cold email from the Early outreach page
  name: string;
  title: string;
  company: string;
  companyKey: string;
  url: string | null;
  channel: "linkedin" | "email";
  sentOn: string | null;
  status: ReferralPersonStatus;
  answeredOn: string | null; // their last answer: accepted, replied, referred or declined
}
export interface ReferralStats {
  day: string;
  checkedOn: string | null; // the day the LinkedIn answers were last checked
  linkedin: {
    // Of the people invited; each step includes those who got further.
    invites: number;
    accepted: number;
    messaged: number;
    replied: number;
    referred: number;
    groups: ReferralGroups;
    covered: number; // invites sent by checkedOn: what the acceptance rate is out of
    acceptedCovered: number;
    known: { messaged: number; replied: number; referred: number }; // already connections, so never invited
    undated: number; // invites with no recorded day, in no week
    weeks: (ReferralGroups & { week: string; sent: number })[]; // by Monday, empty weeks included
  };
  email: { sent: number; followedUp: number; replied: number; weeks: { week: string; sent: number; replied: number }[] };
  companies: ReferralCompanyStats[]; // most people contacted first
  people: ReferralPersonRow[]; // last sent first
}
export type { AtsReport, Dimension, Keyword } from "./ats-score";

// The Early outreach page (src/outreach-leads-api.ts).
export interface OutreachItem {
  person: Person;
  lead: Lead;
  unsure?: string; // when the app may have sent this email before it stopped: the owner checks Gmail's Sent
  sending?: true; // the app is sending it right now: nothing to check yet, and it is not marked sent by hand
  copied?: true; // the unsure email is one the owner copied to send by hand, not one the app was sending
}
export interface OutreachState {
  day: string;
  sentToday: number;
  perDay: number;
  sendFrom: string | null; // the address the owner sends from, for the page; null: not set
  gmail: boolean; // replies are noticed only in the connected mailbox
  today: OutreachItem[]; // drafts to send today, best first
  followUps: OutreachItem[]; // sent, follow-up due
  checkFirst: OutreachItem[]; // a guessed address to check before it goes on the list
  waiting: OutreachItem[]; // drafts beyond today's list, and emails sent with no follow-up due yet
  replied: OutreachItem[];
  done: OutreachItem[];
}
