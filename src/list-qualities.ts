import { listedJobChecklists } from "./db";

type Rubric = "real" | "practice";
interface AssessedRow {
  id: number;
  rubric: Rubric;
}
interface AssessedFacet {
  key: string;
  label: string;
  ids: Set<number>;
}

const PREFIX = "quality:";
const CHECKLIST_BATCH = 256;
// Keep URL-supplied (including stale) labels short and printable before echoing them in facets.
const validLabel = (label: string) => label.length > 0 && label.length <= 200 && label === label.trim() && !/\p{Cc}/u.test(label);

function yesLabel(item: unknown, rubric: Rubric, phasePrefix: string): string | null {
  if (!item || typeof item !== "object" || !("answer" in item) || item.answer !== "yes" || !("key" in item) || typeof item.key !== "string") return null;
  // The legacy shape omitted phase and label, but used the same phase-qualified key.
  if (!item.key.startsWith(phasePrefix) || ("phase" in item && item.phase !== rubric)) return null;
  const criterion = item.key.slice(phasePrefix.length).trim();
  if (!criterion || ("label" in item && typeof item.label !== "string")) return null;
  const label = ("label" in item && typeof item.label === "string" ? item.label.trim() : "") || criterion.replace(/_/g, " ").trim();
  return validLabel(label) ? label : null;
}

function storedItems(checklist: string): readonly unknown[] {
  try {
    const items: unknown = JSON.parse(checklist);
    return Array.isArray(items) ? items : [];
  } catch {
    return [];
  }
}

export function assessedFacets(viewRows: readonly AssessedRow[], requested: readonly string[]): AssessedFacet[] {
  const facets = new Map<string, AssessedFacet>();
  const facet = (key: string, label: string) => {
    let current = facets.get(key);
    if (!current) {
      current = { key, label, ids: new Set() };
      facets.set(key, current);
    }
    return current;
  };

  // A bookmark must still constrain results even when the last matching job leaves this view.
  for (const key of requested) {
    if (!key.startsWith(PREFIX) || key.length > PREFIX.length + 200) continue;
    const label = key.slice(PREFIX.length);
    if (validLabel(label)) facet(key, label);
  }

  for (let start = 0; start < viewRows.length; start += CHECKLIST_BATCH) {
    const rubrics = new Map<number, Rubric>();
    for (const { id, rubric } of viewRows.slice(start, start + CHECKLIST_BATCH)) rubrics.set(id, rubric);
    // Read only saved checklists for jobs in this view; stream the blobs rather than collecting them on list rows.
    for (const { id, checklist } of listedJobChecklists([...rubrics.keys()])) {
      const rubric = rubrics.get(id);
      if (!rubric) continue;
      const prefix = `${rubric}.`;
      for (const item of storedItems(checklist)) {
        const label = yesLabel(item, rubric, prefix);
        if (label) facet(PREFIX + label, label).ids.add(id);
      }
    }
  }
  return [...facets.values()].sort((a, b) => a.label.localeCompare(b.label, "en") || (a.label < b.label ? -1 : Number(a.label > b.label)));
}
