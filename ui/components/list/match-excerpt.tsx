import type { ListRow } from "../../../src/api-types";

export function MatchExcerpt({ match }: { match: NonNullable<ListRow["match"]> }) {
  return (
    <blockquote className="my-1 border-l-2 border-border pl-2.5">
      <span className="block font-medium text-fg">{match.field === "posting" ? "In the posting" : "In the assessment"}</span>
      {match.text}
    </blockquote>
  );
}
