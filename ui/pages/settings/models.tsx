import { RefreshCw, TriangleAlert } from "lucide-react";
import { useState } from "react";
import { toast } from "sonner";
import type { CatalogModel, ModelCatalog, ModelStage } from "../../../src/api-types";
import { Button, Combobox, ListNotice, SkeletonRows, type ComboOption } from "../../components/ui";
import { api, queryClient, refreshAll, useModels } from "../../lib/api";
import { SettingRow, SettingsGroup, SettingsPanel } from "./parts";

export const STAGES: readonly { stage: ModelStage; label: string; description: string; core: boolean }[] = [
  { stage: "triage", label: "Triage", description: "Reads raw titles in batches (triage.batch), once enough have gathered.", core: true },
  { stage: "screen", label: "Screen", description: "Checks each posting for plain dealbreakers, when screen.readPostings is on.", core: true },
  { stage: "prep", label: "Assess and tailor", description: "Scores postings against the rubric and tailors the resume.", core: true },
  { stage: "fill", label: "Fill", description: "Fills application forms in the browser.", core: true },
  { stage: "track", label: "Track mail", description: "Reads replies and records next steps and outcomes.", core: false },
  { stage: "discover", label: "Discover", description: "Searches the web for more companies and boards to watch.", core: false },
  { stage: "locate", label: "Locate", description: "Finds the employer's own posting for a LinkedIn or Indeed job.", core: false },
  {
    stage: "recheck",
    label: "Recheck questions",
    description: "Answers parked questions the profile or resume settles.",
    core: false,
  },
  { stage: "import", label: "Resume import", description: "Turns uploaded files into your Typst resume.", core: false },
  {
    stage: "interview",
    label: "Interview prep",
    description: "Writes the brief for an interview step.",
    core: false,
  },
  {
    stage: "questionnaire",
    label: "Questionnaires",
    description: "Fills in and submits the questionnaires and tests employers send after an application. Defaults to the fill model.",
    core: false,
  },
];

const DEFAULT = "__default__";
const HARNESSES: { id: keyof ModelCatalog["errors"]; label: string; login: string }[] = [
  { id: "omp", label: "omp", login: "omp login" },
  { id: "claude-code", label: "Claude Code", login: "claude auth login" },
  { id: "codex", label: "Codex", login: "bun run codex:login" },
];
const price = (n: number) => (n >= 10 ? n.toFixed(0) : n >= 1 ? n.toFixed(1).replace(/\.0$/, "") : n.toFixed(2));
const option = (m: CatalogModel): ComboOption => ({
  value: m.selector,
  label: m.selector.slice(m.provider.length + 1) || m.selector,
  selected: m.selector,
  group: m.provider,
  ...(m.cost ? { hint: `$${price(m.cost.input)} / $${price(m.cost.output)}` } : {}),
});

function StageRow({
  stage,
  label,
  description,
  value,
  options,
}: {
  stage: ModelStage;
  label: string;
  description: string;
  value: string | null;
  options: ComboOption[];
}) {
  const [saving, setSaving] = useState(false);
  const choose = async (v: string) => {
    const model = v === DEFAULT ? null : v;
    setSaving(true);
    try {
      await api.setModel(stage, model);
      toast.success(`${label} now uses ${model ?? "omp's default"}`, { description: "From its next run." });
      await queryClient.invalidateQueries({ queryKey: ["models"] });
      void refreshAll();
    } catch {
    } finally {
      setSaving(false);
    }
  };
  const all = value && !options.some(o => o.value === value) ? [...options, { value, label: value, group: "Not listed" }] : options;
  return (
    <SettingRow stack label={label} description={description}>
      <Combobox
        aria-label={`${label} model`}
        value={value ?? DEFAULT}
        onValueChange={v => void choose(v)}
        options={all}
        search="Search models…"
        empty="No model matches. Type its full name to use it anyway."
        custom={typed => `Use “${typed}”`}
        disabled={saving}
        className="w-full sm:w-72"
      />
    </SettingRow>
  );
}

export function Models() {
  const { data, isPending } = useModels();
  const [refreshing, setRefreshing] = useState(false);
  const refresh = async () => {
    setRefreshing(true);
    try {
      queryClient.setQueryData(["models"], await api.models(true));
      void queryClient.invalidateQueries({ queryKey: ["setup"] });
    } catch {
    } finally {
      setRefreshing(false);
    }
  };
  const options: ComboOption[] = [{ value: DEFAULT, label: "omp's default", selected: "omp's default" }, ...(data?.catalog.models ?? []).map(option)];
  const group = (core: boolean, title: string) => (
    <>
      <SettingsGroup title={title} />
      {STAGES.filter(s => s.core === core).map(s => (
        <StageRow key={s.stage} {...s} value={data?.stages[s.stage] ?? null} options={options} />
      ))}
    </>
  );
  const failed = HARNESSES.filter(h => data?.catalog.errors[h.id]);
  const models = data?.catalog.models ?? [];
  return (
    <SettingsPanel
      id="models"
      title="Models"
      description="Choose the model each stage uses. Changes take effect on its next run."
      actions={
        data && (
          <Button size="sm" variant="ghost" icon={<RefreshCw />} loading={refreshing} onClick={() => void refresh()} className="-mr-2.5 touch:-mr-3">
            <span className="max-sm:sr-only">Refresh list</span>
          </Button>
        )
      }
      notice={
        failed.length > 0 && (
          <div className="flex flex-col">
            {failed.map(h => (
              <ListNotice key={h.id} tone="warning" icon={<TriangleAlert />}>
                <span className="block min-w-0 [overflow-wrap:anywhere]">
                  {h.label} couldn&apos;t list its models: {data?.catalog.errors[h.id]}
                </span>
                <span className="mt-1 block [overflow-wrap:anywhere]">
                  Sign in with <code className="pane-body font-mono text-fg">{h.login}</code> on this machine to use that provider. You can still type a model
                  by name.
                </span>
              </ListNotice>
            ))}
          </div>
        )
      }
      footer={models.length > 0 && <span>Prices are dollars per million tokens, in / out.</span>}
    >
      {isPending ? (
        <SkeletonRows lead={false} rows={4} className="-mx-(--list-x)" />
      ) : (
        <>
          {group(true, "The pipeline")}
          {group(false, "Supporting work")}
        </>
      )}
    </SettingsPanel>
  );
}
