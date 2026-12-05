# Add a posting

Paste a job URL from the global **Add a posting** button or the Search and commands palette. The UI submits a URL and the server supplies a host and an untitled placeholder; the route immediately puts the new job into `triaged` (Pipeline → Assessing), where it remains "Not assessed yet" until an assessor runs. A duplicate URL is kept in the dialog with a link to its existing job.

## Sub-features

- `add-url` a pasted http(s) URL becomes a job in Pipeline, Assessing; the toast's Open goes to it.
- `add-enter` pressing Enter in the field does the same as the Add posting button.
- `add-duplicate` a known URL is refused in place ("Already tracked", with Open job) and adds nothing. A same-role listing can fold into an existing job only when the server receives company and title; the URL-only UI does not provide these fields.
- `add-invalid` an empty field cannot be submitted; non-URL text is refused in the dialog after the server rejects it.

## How to get to it (user POV)

- Use `button "Add a posting"` in the desktop sidebar or phone top bar. Today also offers it when the work queue is empty.
- Ctrl/⌘+K or `button "Search"` opens `dialog "Search and commands"`; type `add`, then activate `option "Add a posting"`.

## Driving it with Playwright MCP and curl

Preconditions:

- Start from any isolated verification state: `ctl.sh doctor` passes; no seed count, profile state or new job id is assumed. Use a fresh URL under `ats.verify.invalid` for every successful add. For API evidence, record the `id` in the browser's `POST /api/jobs` response, toast's **Open** destination, or `GET /api/jobs?view=pipeline&group=assessing`.

- **Global entry.** Use the desktop sidebar’s **Add a posting** button. Expect `dialog "Add a posting"` and `textbox "Job URL"` focused, with `button "Add posting"` disabled. Test the phone top bar or palette separately when verifying those entry points.
- **Add by button.** Enter `https://ats.verify.invalid/question/<unique-token>` and click **Add posting**. The dialog closes; toast `Posting added` offers **Open**. Inspect the `POST /api/jobs` response: status 200 and `{"id":<new id>}`. `GET /api/jobs/<id>` should show `source:"manual"`, `status:"triaged"`, the supplied URL, title `(untitled posting)`, and company `ats.verify.invalid`. Activate toast **Open** and check `#pipeline/<id>` shows the job under Assessing, with `Not assessed yet`.
- **Add by Enter.** Open the dialog from a different entry point, enter `https://ats.verify.invalid/straight/<another-unique-token>`, and press Enter in the textbox. Expect the same toast and status. Capture the returned id; do not assume it follows any seed id.
- **Duplicate.** Reopen the dialog and submit the exact first URL. It stays open with the URL intact, `status "Already tracked"` and **Open job**; confirm `POST /api/jobs` was 409 with `{"error":"already known","id":<first id>}` and that the pipeline assessing count did not grow. **Open job** closes the dialog on `#job/<first id>`.
- **Palette entry.** Open Search and commands, type `add`, then press Enter while **Add a posting** is selected (or activate that option). Add a third fresh URL and confirm the new returned id and Pipeline record as above. The command is `option "Add a posting"`; the dialog button is still `button "Add posting"`.
- **Invalid and empty.** Submit `not a url`; the dialog shows an `alert` with `A posting URL is required.` and no success toast; confirm `POST /api/jobs` returned 400. Clear the field: **Add posting** is disabled. This is distinct from the empty-field case, which is never submitted.
- **Proof.** Capture the snapshot and screenshot before and after each entry point, success, duplicate and invalid attempt. Record each `POST /api/jobs` status/body, `GET /api/jobs/<returned id>`, and `/api/jobs?view=pipeline&group=assessing` before and after. Finish with `/__verify`; a posting journey makes no outbound calls and should leave `"refusedOutbound":[]`.

## Gotchas

- Added jobs stay in `triaged` / Assessing and show "Not assessed yet": assessment needs a model. Do not claim the toast's `It will be assessed shortly` means an assessment happened.
- A URL-only manual add is displayed with `(untitled posting)` and its URL host as the company; two different URLs on one host remain separate jobs. The dialog has no title/company fields, so it cannot test the server's same-role fold.
- The POST route can exercise same-role folding separately only with an explicit company and title. Choose a unique known job, then submit another distinct URL with that same company/title to `POST /api/jobs`; verify the 200 or 409 body, the existing job's `sources`, and that no second job was created. Do not reuse a seed title/URL as a baseline unless `/api/jobs/<id>` first confirms it exists.
- With approval set to Auto-apply, the UI still does not prove that a hand-added posting waits in Review. The isolated instance uses gated approval; don't claim either live behavior here.
- LinkedIn or Indeed URLs follow a different locate path on retry and need network access. Use `ats.verify.invalid`.
- The command palette filters command values: type `add` (or `posting`); typing the full label `add a posting` can fail to match.
