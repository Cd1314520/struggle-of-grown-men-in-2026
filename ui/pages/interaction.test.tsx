// What a click or a key does on a page, where the text a page shows and what it sends could differ.
import { QueryClientContext } from "@tanstack/react-query";
import { afterEach, describe, expect, it } from "bun:test";
import type { JobDetail } from "../../src/api-types";
import type { QuestionGroup } from "../../src/questions";
import type { Step } from "../../src/steps";
import { press, shallow } from "../../tests/shallow";
import { Button, EmptyState, Input } from "../components/ui";
import { queryClient } from "../lib/api";
import type { JobActions, StepFields } from "./job/actions";
import type { Decision } from "./job/decision";

// The router reads the address as it loads; there is no page here.
const page = globalThis as { location?: unknown };
const address = page.location;
page.location = { hash: "" };
const { useDecision } = await import("./job/decision");
const { localInput } = await import("./job/model");
const { StepForm, StepItem } = await import("./job/process");
const { FileView } = await import("./profile/index");
const { FocusPane } = await import("./questions/focus");
const { Typed } = await import("./settings/field");
if (address === undefined) delete page.location;
else page.location = address;

const contexts = new Map<unknown, unknown>([[QueryClientContext, queryClient]]);
const zone = process.env.TZ;
afterEach(() => {
  if (zone === undefined) delete process.env.TZ;
  else process.env.TZ = zone;
  queryClient.clear();
});

const step = {
  id: 5,
  job_id: 1,
  kind: "interview",
  title: "Phone screen",
  state: "scheduled",
  due_at: null,
  scheduled_at: "2026-12-10T15:00:00.000Z",
  link: null,
  detail: null,
  done_at: null,
  done_note: null,
} as unknown as Step;

describe("editing a step", () => {
  const due = "2026-12-11T04:59:00.000Z"; // 23:59 on the 10th in Chicago
  const open = () => {
    process.env.TZ = "America/Chicago";
    const sent: Partial<StepFields>[] = [];
    const form = shallow(StepForm, {
      step: { ...step, due_at: due },
      submit: (f: Partial<StepFields>) => void sent.push(f),
      busy: false,
      onCancel: () => undefined,
    });
    const save = () => press(form.props("form"), "onSubmit", { preventDefault: () => undefined });
    return { form, sent, save, day: () => form.props(Input, p => p["type"] === "date") };
  };

  it("shows a deadline's local day, and leaves its time alone when only the title changes", () => {
    const { form, sent, save, day } = open();
    expect(day()?.["value"]).toBe("2026-12-10");
    press(
      form.props(Input, p => p["value"] === "Phone screen"),
      "onChange",
      { target: { value: "Call" } },
    );
    save();
    expect(sent[0]?.title).toBe("Call");
    expect(sent[0]).not.toHaveProperty("due");
  });

  it("sends a day that was changed or cleared", () => {
    for (const value of ["2026-12-20", ""]) {
      const { sent, save, day } = open();
      press(day(), "onChange", { target: { value } });
      save();
      expect(sent[0]?.due).toBe(value);
    }
  });

  it("starts a change of time from the time booked now, not the one booked when the page opened", () => {
    const a = {} as JobActions;
    const item = shallow(StepItem, { step, company: "Acme", a });
    const moved = "2026-12-12T18:30:00.000Z";
    item.rerender({ step: { ...step, scheduled_at: moved }, company: "Acme", a });
    press(
      item.props(Button, p => p["children"] === "Change time"),
      "onClick",
    );
    expect(item.props(Input, p => p["type"] === "datetime-local")?.["value"]).toBe(localInput(moved));
  });
});

describe("a typed setting", () => {
  const field = () => {
    const saved: unknown[] = [];
    const typed = shallow(Typed, {
      value: "10",
      parse: (text: string) => ({ value: text }),
      onCommit: (v: unknown) => {
        saved.push(v);
        return Promise.resolve(true);
      },
      disabled: false,
      "aria-label": "Limit",
    });
    const input = () => typed.props(Input);
    // As in a browser: leaving the field calls the blur handler of the render the key was pressed in.
    const key = (name: string) => {
      const now = input();
      press(now, "onKeyDown", { key: name, currentTarget: { blur: () => press(now, "onBlur") }, preventDefault: () => undefined });
    };
    return { saved, input, key, type: (value: string) => press(input(), "onChange", { target: { value } }) };
  };

  it("is dropped by Escape, not saved", () => {
    const { saved, input, key, type } = field();
    type("99");
    key("Escape");
    expect(saved).toEqual([]);
    expect(input()?.["value"]).toBe("10");
  });

  it("is saved by Enter, also after an earlier Escape", () => {
    const { saved, key, type } = field();
    type("99");
    key("Escape");
    type("12");
    key("Enter");
    expect(saved).toEqual(["12"]);
  });
});

describe("a question several applications ask", () => {
  it("is answered for the application shown once the first one is closed", () => {
    const job = (id: number) => ({ id, company: "Acme", title: `Intern ${id}`, score: null, gateId: `gate-${id}`, askedAt: "2026-12-01", queuedAfter: 0 });
    const group = {
      key: "k",
      kind: "question",
      text: "Start date?",
      context: "",
      options: ["May", "June"],
      why: null,
      missing: null,
      jobs: [job(1), job(2)],
      createdAt: "2026-12-01",
      openedAt: 0,
    } as QuestionGroup;
    const answered: string[] = [];
    const props = {
      group,
      index: 0,
      total: 1,
      sending: null,
      autoFocus: false,
      canAnswer: () => true,
      onAnswer: (a: { gateId: string }) => void answered.push(a.gateId),
      onMove: () => undefined,
      onSkip: () => undefined,
      onBack: () => undefined,
    };
    const pane = shallow(FocusPane, props);
    pane.rerender({ ...props, group: { ...group, jobs: [job(2)] } });
    // A keyed option card: the only elements with a label and a pick handler.
    const card = pane.any(p => p["label"] === "May" && "onPick" in p);
    press(card, "onPick");
    expect(answered).toEqual(["gate-2"]);
  });
});

describe("approving a submission", () => {
  it("is not offered while a change is typed but not sent, and is again once it is dropped", () => {
    const job = {
      id: 1,
      company: "Acme",
      title: "Intern",
      status: "needs_input",
      gate: { id: "gate-1", kind: "confirm_submit", text: "Name: Sam Lee", context: null, options: [] },
      submissionAmbiguous: false,
      vncUrl: null,
      blockers: [],
      events: [],
      steps: [],
    } as unknown as JobDetail;
    const a = { busy: null, act: () => Promise.resolve(true) } as unknown as JobActions;
    const shown: { decision: Decision | null } = { decision: null };
    function Card() {
      const { decision } = useDecision(job, "confirm_submit", a);
      shown.decision = decision;
      return decision?.body;
    }
    const card = shallow(Card, {}, contexts);
    const primary = () => {
      card.props("div");
      return shown.decision?.primary?.label;
    };
    const change = () => card.any(p => p["label"] === "Changes for this application");
    expect(primary()).toBe("Approve submission");
    shown.decision?.secondary.find(s => s.key === "change")?.run();
    press(change(), "onChange", "Use the other phone number");
    expect(primary()).toBeUndefined();
    press(
      card.props(Button, p => p["children"] === "Cancel"),
      "onClick",
    );
    expect(primary()).toBe("Approve submission");
    expect(change()).toBeUndefined();
  });
});

describe("a profile file that could not be loaded", () => {
  it("says so and offers to try again, and does not call it empty", async () => {
    const file = "resume-notes.md";
    // Without this the page would show the retry it starts on opening, which this test does not run.
    queryClient.setQueryDefaults(["profile", file], { retryOnMount: false });
    await queryClient.query({ queryKey: ["profile", file], queryFn: () => Promise.reject(new Error("offline")), retry: false }).catch(() => undefined);
    const failed = shallow(FileView, { file }, contexts).props(EmptyState);
    expect(String(failed?.["title"])).toStartWith("Couldn't load");
    queryClient.setQueryData(["profile", file], "");
    expect(String(shallow(FileView, { file }, contexts).props(EmptyState)?.["title"])).not.toContain("Couldn't load");
  });
});
