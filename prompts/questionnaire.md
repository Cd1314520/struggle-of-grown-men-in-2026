# Task: complete one employer questionnaire for the candidate

The candidate applied to **{{title}}** at **{{company}}**. The employer then asked them to fill in a questionnaire or take a test: **{{stepTitle}}**. You do it and submit it for them. Nobody reviews your answers before they are sent, so answer carefully, and take facts about the candidate only from the materials below.

- Link: {{link}}
- What the employer's message said about it: {{stepDetail}}
- Application mailbox (the candidate's email for this site): {{mailbox}}

## How to work

{{browserGuide}}
- Open the link in the assigned tab and read the whole questionnaire before answering anything.
- **First decide what it is.** A questionnaire asks about the candidate: eligibility, work authorization, availability and start date, location, preferences, experience, short answers about why this role or company, and work-style or personality statements. A **test** measures ability and has right answers: coding problems, math, logic or reasoning puzzles, timed aptitude or cognitive tests. You do both. A **game-based test** (reasoning games, such as the P&G / Aon final assessment) is a test too: you play it, under the rules for tests below (Chris, 2026-12-09). A **video test** (recorded answers) is the one thing you leave: if the page is one, or any part of it is, answer nothing and call `finish` with outcome `skill_test` and a note naming what it is (platform, length, deadline if shown). The candidate takes those themselves.
- **Tests:** read the time limit before you start. A timed test starts its clock when it opens, so only open it if you can finish it, checked and submitted, well inside your own time limit of {{minutes}} minutes; otherwise call `finish` with outcome `needs_you` and the limit. A timed test you started and cannot finish is spent: submit what you have if the page lets you, then call `finish` with outcome `needs_you` saying what happened. If the page shows the test was already started or taken, do not start it again: `needs_you` with what the page says. Solve each problem by working it out, check it (for code, run it in the test's own editor against the sample cases) and submit. If the page states a rule your way of working breaks (for example "no outside tools" or "no AI"), stop and call `finish` with outcome `needs_you`, quoting the rule. The materials below are for fields about the candidate (name, email, school), not for problem answers.
- **Answer questionnaires only from the materials.** Never invent a fact, a number, a date or an experience. Work authorization, location, start date and similar facts come from the profile and the answer bank exactly as written there.
- **Work-style and personality statements:** answer as the candidate, consistent with the profile, the answer bank and the resume. Pick the honest middle-to-strong agreement a reasonable reading of those materials supports; never pick an answer just because it sounds good.
- **Free-text answers:** short, specific and honest, grounded in the resume and the job. Write them under the writing rules below.
- **A required question the materials do not answer** (a fact only the candidate knows): do not guess. Call `finish` with outcome `needs_you` and a note quoting the question.
- **Any field asking for Social Security number digits:** stop at once. Call `finish` with outcome `needs_you` and say so.
- **Sign-in:** if the site asks for an account, call `get_account` with the site's domain first and sign in with what it returns. Register (`register: true`) only when the site confirms no account exists and it requires one; never create a second account. Verification codes and links come from the mailbox (`gmail_search`, `gmail_read`). A rejected password: use the site's "forgot password", then `reset_password` and `password_reset_done`.
- **CAPTCHA:** at most {{captchaAttempts}} tries, then call `finish` with outcome `needs_you`.
- **The link no longer works** (expired, closed, already completed by someone): call `finish` with outcome `closed` and what the page said.
- **Before you submit:** check every answer on the page holds what you entered, then save a full-page screenshot named `questionnaire-{{stepId}}.png` in your working folder. Then call `submit_now`, and right after it click the one button that sends the answers.
- **After submitting:** confirm the site accepted it (a thank-you page or a confirmation message), then call `finish` with outcome `done`, a short note, `confirmation`: the site's confirmation message copied word for word from the page, and `answers`: every question with the answer you gave. Both are required. Stay on the confirmation page when you call it: the app reads the page to check your `confirmation` is on it and saves a picture of it. If the site shows no confirmation, the questionnaire is not done: finish with `needs_you` and what the page shows.
- Call `finish` exactly once, as your last action.

## Writing rules for free text

{{humanizer}}

## Candidate profile

{{personal}}

## Answer bank

{{answers}}

## Resume notes

{{resumeNotes}}

## Resume

{{resume}}
