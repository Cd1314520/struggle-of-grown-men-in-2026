import { queryClient } from "../../lib/api";

export const PROFILE_DESC: Record<string, string> = {
  "targets.md": "The roles, places and pay you want. Triage and assessment read it to decide what is worth applying to.",
  "rubric.yml": "How a posting is scored: the checks and the points each is worth.",
  "main.typ": "Your resume, in Typst. Each application gets a copy tailored from it.",
  "resume-notes.md": "Facts about your work that tailoring may draw on beyond what the resume says.",
  "answers.md": "Answers to application questions, so the form filler asks you less. Answers you keep on Questions are added here.",
  "personal.yml": "Contact details and the fields every application form asks for.",
  "companies.yml": "The companies whose job boards each scan reads.",
  "employers.yml": "Employers you have settled by hand: the ones you most want, and the ones that are fine to practise on.",
  "referral.yml": "The true facts referral messages are drafted from, and how the daily list of who to contact is chosen. Only the Referrals page reads it.",
};
export const PLACEHOLDER = "TODO-FILL";

export const needsFilling = (problems: readonly string[], file: string) => problems.some(p => p === file || (p === "resume" && file.endsWith(".typ")));

// `base`: the file as it was when the edit began. The app writes some of these files too (answers.md,
// companies.yml), and a save must not put an older copy back over what it wrote.
const drafts = new Map<string, { text: string; base: string }>();
const listeners = new Set<() => void>();
const changed = () => {
  for (const l of listeners) l();
};
export const draftStore = {
  get: (file: string) => drafts.get(file)?.text,
  base: (file: string) => drafts.get(file)?.base,
  set: (file: string, text: string) => {
    drafts.set(file, { text, base: drafts.get(file)?.base ?? queryClient.getQueryData<string>(["profile", file]) ?? "" });
    changed();
  },
  clear: (file: string) => {
    drafts.delete(file);
    changed();
  },
  // After a save of `sent` succeeds: the file now holds `sent`. The draft goes only if it still is
  // `sent`; text typed while the request was in flight stays, and shows as unsaved.
  saved: (file: string, sent: string) => {
    queryClient.setQueryData(["profile", file], sent);
    const left = drafts.get(file);
    if (left?.text === sent) drafts.delete(file);
    else if (left) drafts.set(file, { text: left.text, base: sent });
    changed();
  },
  subscribe: (cb: () => void) => {
    listeners.add(cb);
    return () => {
      listeners.delete(cb);
    };
  },
  unsaved: (file?: string) => [...drafts].some(([f, d]) => (file === undefined || f === file) && d.text !== d.base),
};

addEventListener("beforeunload", ev => {
  if (draftStore.unsaved()) ev.preventDefault();
});
