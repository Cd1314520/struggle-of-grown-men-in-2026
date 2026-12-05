import { isMap, isSeq, parseDocument } from "yaml";

interface Criterion {
  id: string;
  label: string;
  statement: string;
  required: boolean;
  weight: number;
  screen: boolean;
  at: number;
}

interface Phase {
  key: "practice" | "real";
  name: string;
  threshold: number | null;
  criteria: Criterion[];
}

const PHASES = [
  ["practice", "Practice"],
  ["real", "Real"],
] as const;

const str = (v: unknown) => (typeof v === "string" ? v : typeof v === "number" ? String(v) : "");

export function rubricOf(text: string): Phase[] | null {
  try {
    const doc = parseDocument(text);
    if (doc.errors.length) return null;
    const phases: Phase[] = [];
    for (const [key, name] of PHASES) {
      const node = doc.get(key, true);
      if (!isMap(node)) continue;
      const list = node.get("criteria", true);
      if (!isSeq(list)) continue;
      const threshold = node.get("threshold");
      const criteria = list.items.flatMap(item => {
        if (!isMap(item)) return [];
        const c = item.toJSON() as Record<string, unknown>;
        const weight = typeof c["weight"] === "number" ? c["weight"] : 0;
        return [
          {
            id: str(c["id"]),
            label: str(c["label"]) || str(c["id"]),
            statement: str(c["statement"]),
            required: c["required"] === true,
            weight,
            screen: c["screen"] !== false,
            at: item.range?.[0] ?? 0,
          },
        ];
      });
      phases.push({ key, name, threshold: typeof threshold === "number" ? threshold : null, criteria });
    }
    return phases.length ? phases : null;
  } catch {
    return null;
  }
}

const points = (n: number) => `${n > 0 ? "+" : n < 0 ? "−" : ""}${Math.abs(n)} pts`;

export function RubricView({ phases, fallback }: { phases: Phase[]; fallback: { practice: number; real: number } | null }) {
  return (
    <div className="max-w-[56rem] space-y-6 px-(--list-x) py-4">
      {phases.map(p => {
        const threshold = p.threshold ?? fallback?.[p.key];
        return (
          <section key={p.key} className="space-y-2">
            <h3 className="pane-heading">{p.name}</h3>
            {threshold !== undefined && <p className="pane-caption">Passing score: {threshold}</p>}
            <ul className="divide-y divide-border">
              {p.criteria.map(c => (
                <li key={c.id} data-at={c.at} className="space-y-1 py-3 [overflow-wrap:anywhere]">
                  <p className="pane-body font-medium">{c.label}</p>
                  {c.statement && <p className="pane-body whitespace-pre-wrap">{c.statement}</p>}
                  <p className="pane-caption">{c.required ? "Required" : points(c.weight)}</p>
                  {!c.screen && <p className="pane-caption">Full assessment only</p>}
                </li>
              ))}
            </ul>
          </section>
        );
      })}
    </div>
  );
}
