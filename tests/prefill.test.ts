import { describe, expect, it } from "bun:test";
import { buildFacts, decide, finished, holds, pick, type Facts, type Field, type Plan } from "../src/prefill";

const facts: Facts = buildFacts(
  {
    first_name: "Ada",
    middle_name: "Byron",
    last_name: "Lovelace",
    preferred_name: null,
    phone: "+1 (512) 555-0100",
    address: { street: "Available on Request", city: "Austin", state: "TX", postal_code: "78701", country: "United States" },
    links: { linkedin: "https://linkedin.com/in/ada", github: null, website: null },
    current_company: "Analytical Engines",
    current_title: "AI Engineer",
    education: [{ school: "University of Texas at Austin", degree: "Bachelor of Science", field: "Computer Science", graduated: "May 2020" }],
    prefill: {
      work_authorized: "yes",
      sponsorship: "no",
      adult: "yes",
      previously_employed: "no",
      referred: "no",
      relocate: "yes",
      hispanic: "no",
      eeo: "decline",
      gender_if_required: "Male",
      sms_consent: "yes",
      how_heard: ["LinkedIn", "Job board", "Other"],
    },
  },
  "ada@example.com",
  "/jobs/1/resume.pdf",
);

const text = (question: string, kind: Field["kind"] = "text"): Field => ({ id: "1", kind, question, required: true });
const choice = (question: string, options: string[], kind: Field["kind"] = "radio", required = true): Field => ({
  id: "1",
  kind,
  question,
  required,
  options: options.map((o, i) => ({ tag: `1.${i}`, value: String(i), text: o })),
});
const picked = (field: Field) => {
  const plan = decide(field, facts);
  return plan && "choose" in plan ? (pick(field.options ?? [], plan)?.text ?? "(none)") : plan;
};

describe("prefill decides", () => {
  it("types the candidate's plain facts", () => {
    const cases: [string, string][] = [
      ["First Name*", "Ada"],
      ["Last Name*", "Lovelace"],
      ["Middle Name", "Byron"],
      ["Middle", "Byron"],
      ["Middle initial", "B"],
      ["Name", "Ada Lovelace"],
      ["Email*", "ada@example.com"],
      ["Full name✱", "Ada Lovelace"],
      ["Phone", "+1 (512) 555-0100"],
      ["LinkedIn Profile", "https://linkedin.com/in/ada"],
      ["Current company", "Analytical Engines"],
      ["Current location", "Austin, TX"],
      ["City", "Austin"],
      ["Zip Code", "78701"],
      ["What state do you live in? *", "TX"],
    ];
    for (const [question, value] of cases) expect(decide(text(question), facts)).toEqual({ text: value });
  });

  it("leaves what the facts do not settle, or settle as blank", () => {
    for (const question of [
      "Preferred First Name",
      "Website",
      "Reference phone number",
      "Emergency contact name",
      "Confirm email",
      "If you were referred, please list who referred you.",
      "Why do you want to work here?",
      "What is your hourly compensation target?*",
    ])
      expect(decide(text(question), facts)).toBeNull();
    expect(decide(text("Briefly describe a time you led a project*", "textarea"), facts)).toBeNull();
  });

  it("uploads the resume and nothing else", () => {
    expect(decide(text("Attach resume", "file"), facts)).toEqual({ upload: "/jobs/1/resume.pdf" });
    expect(decide(text("Attach cover_letter", "file"), facts)).toBeNull();
  });

  it("answers the plain yes/no questions from the profile", () => {
    const yesNo = ["Yes", "No"];
    expect(picked(choice("Are you legally authorized to work in the United States?*", yesNo))).toBe("Yes");
    expect(picked(choice("Can you provide proof you are legally authorized to work in the United States?", yesNo))).toBe("Yes");
    expect(picked(choice("Will you now or in the future require sponsorship for employment visa status?", yesNo))).toBe("No");
    expect(picked(choice("Are you at least 18 years of age?", yesNo, "select"))).toBe("Yes");
    expect(picked(choice("Have you ever worked for RoadRunner?*", yesNo, "combobox"))).toBe("No");
    expect(picked(choice("Are you willing to relocate?", yesNo))).toBe("Yes");
  });

  it("answers a work authorization question that takes in sponsorship from both profile answers", () => {
    const answer = (question: string, answers: Pick<Facts["answers"], "work_authorized" | "sponsorship">) => {
      const { work_authorized: _w, sponsorship: _s, ...rest } = facts.answers;
      const plan = decide(choice(question, ["Yes", "No"]), { ...facts, answers: { ...rest, ...answers } });
      return plan && "choose" in plan ? pick([{ text: "Yes" }, { text: "No" }], plan)?.text : null;
    };
    for (const question of [
      "Are you authorized to work in the United States without sponsorship?",
      "Are you legally authorized to work in the US without the need for visa sponsorship, now or in the future?*",
      "Are you eligible to work in the U.S. and will not now or in the future require employer sponsorship?",
      "Are you able to work in the US without the need for sponsorship?",
    ]) {
      expect(answer(question, { work_authorized: "yes", sponsorship: "no" })).toBe("Yes");
      expect(answer(question, { work_authorized: "yes", sponsorship: "yes" })).toBe("No");
      expect(answer(question, { work_authorized: "no", sponsorship: "no" })).toBe("No");
      expect(answer(question, { work_authorized: "yes" })).toBeNull();
      expect(answer(question, { sponsorship: "no" })).toBeNull();
    }
    // These name sponsorship and "without" or "not", but a yes means something else.
    for (const question of [
      "Without permanent residency, will you require sponsorship?",
      "Are you currently on a visa or without permanent residency such that you will require sponsorship?",
      "Are you unable to work without sponsorship?",
      "Would you be unable to work in the United States without visa sponsorship?",
      "Are you not authorized to work in the United States without sponsorship?",
      "If you are not a citizen, will you require sponsorship?",
      "Are you authorized to work in the United States without sponsorship, or will you require it later?",
      "Is it true that you cannot work in the US without sponsorship?",
    ])
      for (const sponsorship of ["yes", "no"] as const) expect(answer(question, { work_authorized: "yes", sponsorship })).toBeNull();
    const plain = "Are you legally authorized to work in the United States?";
    expect(answer(plain, { work_authorized: "yes", sponsorship: "yes" })).toBe("Yes");
    expect(answer(plain, { work_authorized: "yes" })).toBe("Yes");
    const needs = "Will you now or in the future require sponsorship to be authorized to work in the United States?";
    expect(answer(needs, { work_authorized: "yes", sponsorship: "yes" })).toBe("Yes");
    expect(answer(needs, { work_authorized: "yes", sponsorship: "no" })).toBe("No");
    const remark = "Are you authorized to work in the United States? We cannot offer sponsorship.";
    expect(answer(remark, { work_authorized: "yes", sponsorship: "no" })).toBe("Yes");
    expect(answer(remark, { work_authorized: "yes", sponsorship: "yes" })).toBeNull();
    // One yes or no cannot answer two questions.
    expect(answer("Are you authorized to work in the United States, or do you require sponsorship?", { work_authorized: "yes", sponsorship: "no" })).toBeNull();
  });

  it("leaves questions that only look like the plain ones", () => {
    const yesNo = ["Yes", "No"];
    for (const question of [
      "For this role, we do not provide any form of visa sponsorship. Do you understand?",
      "Are you authorized to work in a country other than the United States?",
      "Have you participated in an interview process for this position before?",
      "If you answered yes to the question above, please explain",
    ])
      expect(decide(choice(question, yesNo), facts)).toBeNull();
  });

  it("declines EEO questions, and answers Hispanic or Latino", () => {
    expect(picked(choice("Gender", ["Male", "Female", "Decline to self-identify"], "combobox"))).toBe("Decline to self-identify");
    expect(picked(choice("Veteran Status", ["I am not a protected veteran", "I don't wish to answer"], "combobox"))).toBe("I don't wish to answer");
    expect(picked(choice("Race", ["White", "Asian", "Hispanic or Latino", "Decline to self-identify"]))).toBe("Decline to self-identify");
    expect(picked(choice("Are you Hispanic/Latino?", ["Yes", "No", "Decline to self-identify"], "combobox"))).toBe("No");
    expect(picked(choice("Gender", ["Male", "Female"], "select"))).toBe("Male");
    expect(decide(choice("Gender", ["Male", "Female"], "select", false), facts)).toBeNull();
    const closed = decide({ id: "1", kind: "combobox", question: "Gender", required: false }, facts);
    expect(closed && "choose" in closed && pick([{ text: "Male" }, { text: "Decline To Self Identify" }], closed)?.text).toBe("Decline To Self Identify");
  });

  it("picks the source and text-message consent options it was told to prefer", () => {
    expect(picked(choice("Phone", ["Yes - I consent to receiving text messages", "No - I do not consent to receiving text messages"], "radio", false))).toBe(
      "Yes - I consent to receiving text messages",
    );
    expect(picked(choice("How did you hear about us?", ["Riveron's Website", "Glassdoor", "LinkedIn", "Other"]))).toBe("LinkedIn");
    expect(picked(choice("How did you hear about this job?", ["Friend", "Other"]))).toBe("Other");
    expect(picked(choice("Text message consent", ["No - I do not consent to receiving text messages", "Yes - I consent to receiving text messages"]))).toBe(
      "Yes - I consent to receiving text messages",
    );
  });

  it("picks the country, state and school in lists", () => {
    expect(picked(choice("Country", ["Canada", "United States of America", "Mexico"], "combobox"))).toBe("United States of America");
    expect(picked(choice("State", ["Tennessee", "Texas", "Utah"], "select"))).toBe("Texas");
    expect(picked(choice("School", ["University of Texas at Arlington", "University of Texas at Austin"], "combobox"))).toBe("University of Texas at Austin");
    expect(picked(choice("Degree", ["High School", "Bachelor's Degree", "Master's Degree"], "select"))).toBe("Bachelor's Degree");
    expect(picked(choice("What is your highest level of completed education? *", ["High school", "Bachelor's degree"], "combobox"))).toBe("Bachelor's degree");
  });
});

describe("prefill compares", () => {
  const plan = (p: Plan) => p;
  it("knows a field already holding the candidate's value", () => {
    expect(holds("(512) 555-0100", plan({ text: "+1 (512) 555-0100" }))).toBe(true);
    expect(holds("ADA@example.com", plan({ text: "ada@example.com" }))).toBe(true);
    expect(holds("ada.l@gmail.com", plan({ text: "ada@example.com" }))).toBe(false);
    expect(holds("United States", plan({ choose: [/^united states\b/i] }))).toBe(true);
  });
});

describe("highest completed education (B5)", () => {
  const studying = (graduated: string | undefined, degree = "B.S. in Electrical Engineering") =>
    buildFacts(
      { education: [{ school: "University of Houston", degree, field: "Electrical Engineering", ...(graduated === undefined ? {} : { graduated }) }] },
      "ada@example.com",
      "resume.pdf",
    );
  const options = ["High School", "Associate's Degree", "Bachelor's Degree", "Master's Degree"];

  it("leaves the highest completed education to the agent while the degree is still in progress", () => {
    for (const facts of [studying("May 2099"), studying(undefined), studying("Expected May 2099")]) {
      for (const q of ["What is your highest level of completed education? *", "Highest level of education"])
        expect(decide(choice(q, options, "select"), facts)).toBeNull();
      // The degree being studied for is still given where the form asks for the degree itself.
      expect(
        pick(
          options.map(text => ({ text })),
          decide(choice("Degree", options, "select"), facts) as { choose: RegExp[] },
        )?.text,
      ).toBe("Bachelor's Degree");
    }
  });

  it("gives the highest completed education once the degree is finished", () => {
    const plan = decide(choice("What is your highest level of completed education? *", options, "select"), studying("May 2020"));
    expect(
      plan && "choose" in plan
        ? pick(
            options.map(text => ({ text })),
            plan,
          )?.text
        : plan,
    ).toBe("Bachelor's Degree");
  });

  it("never falls back to a bachelor's option for another degree", () => {
    const plan = decide(choice("Degree", options, "select"), studying("May 2020", "Master of Science"));
    expect(
      plan && "choose" in plan
        ? pick(
            options.map(text => ({ text })),
            plan,
          )?.text
        : plan,
    ).toBeUndefined();
  });
});

describe("graduation date has passed (B5)", () => {
  const today = new Date(2026, 11, 10, 9, 30);
  it("keeps the earlier results", () => {
    for (const [text, done] of [
      ["May 2029", false],
      ["Expected May 2029", false],
      ["", false],
      ["2026", false],
      ["Dec 2025", true],
    ] as const)
      expect([text, finished(text, today)]).toEqual([text, done]);
  });
  it("uses the day when one is given; graduation day counts as done", () => {
    expect(finished("December 20, 2026", today)).toBe(false);
    expect(finished("December 20, 2026", new Date(2026, 11, 20, 8))).toBe(true);
    expect(finished("2026-12-09", today)).toBe(true);
    expect(finished("2026-12-11", today)).toBe(false);
    expect(finished("12/10/2026", today)).toBe(true);
  });
  it("reads a day only next to the month name, never from other small numbers", () => {
    for (const [text, done] of [
      ["December 2026 (GPA: 3.8)", false],
      ["Dec 20 2026", false],
      ["20 December 2026", false],
      ["December 20th, 2026", false],
      ["December 9th, 2026", true],
      ["9 Dec 2026", true],
      ["May 2020, 3.8 GPA", true],
      ["2026 (3.9)", false],
      ["2025 (3.9)", true],
      ["Class of 2027", false],
      ["Class of 2025", true],
    ] as const)
      expect([text, finished(text, today)]).toEqual([text, done]);
    expect(finished("December 2026 (GPA: 3.8)", new Date(2026, 11, 31, 8))).toBe(true);
  });
  it("takes a month alone as its last day and a year alone as December 31", () => {
    expect(finished("Nov 2026", new Date(2026, 10, 29))).toBe(false);
    expect(finished("Nov 2026", new Date(2026, 10, 30))).toBe(true);
    expect(finished("2025-11", new Date(2025, 10, 30))).toBe(true);
    expect(finished("2025-11", new Date(2025, 10, 29))).toBe(false);
    expect(finished("2025", new Date(2025, 11, 30))).toBe(false);
    expect(finished("2025", new Date(2025, 11, 31))).toBe(true);
  });
  it("treats an impossible month or day as unknown", () => {
    for (const text of ["2025-13", "2025-02-30", "February 30, 2025", "13/2025", "garbage"]) expect([text, finished(text, today)]).toEqual([text, false]);
  });
});
