import { Segments } from "../../components/ui";
import { useSummary } from "../../lib/api";
import { navigate, useRoute } from "../../lib/router";
import { RunMenu } from "./automations";
import { Blockers } from "./blockers";
import { Highlights } from "./highlights";
import { FullLog } from "./log";
import type { ActivityHead } from "./parts";

const VIEWS = [
  { value: "highlights", label: "Highlights" },
  { value: "blockers", label: "Blockers" },
  { value: "log", label: "Full log" },
] as const;

export function ActivityPage() {
  const { parts } = useRoute();
  const { data: s } = useSummary();
  const view = VIEWS.find(v => v.value === parts[0])?.value ?? "highlights";
  const stuckCount = s ? s.attention.blocked + s.attention.failed : 0;
  const head: ActivityHead = {
    view: (
      <Segments
        aria-label="Activity view"
        value={view}
        segments={VIEWS.map(v => ({
          value: v.value,
          label: v.label,
          ...(v.value === "blockers" && stuckCount > 0 ? { count: stuckCount, tone: "warning" as const } : {}),
        }))}
        onValueChange={v => {
          navigate(v === "highlights" ? "activity" : `activity/${v}`);
        }}
      />
    ),
    run: <RunMenu s={s} size="sm" />,
    summary: s,
  };
  return view === "highlights" ? <Highlights head={head} /> : view === "blockers" ? <Blockers head={head} /> : <FullLog head={head} />;
}
