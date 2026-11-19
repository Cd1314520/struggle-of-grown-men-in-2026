import { describe, it } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const prelude = `
import assert from "node:assert/strict";
import { db } from ${JSON.stringify(join(import.meta.dir, "../src/db.ts"))};
import { listJobs } from ${JSON.stringify(join(import.meta.dir, "../src/listing.ts"))};
import { assessedFacets } from ${JSON.stringify(join(import.meta.dir, "../src/list-qualities.ts"))};
let next = 1;
function job(checklist, practice_assessment = null) {
  const id = next++;
  db.query("INSERT INTO jobs (id, url, source, company, title, status, found_at, checklist, practice_assessment) VALUES (?, ?, 'test', 'Co', 'Engineer', 'held', '2026-10-20', ?, ?)").run(id, "https://example.test/" + id, checklist, practice_assessment);
  return id;
}
`;
function scenario(body: string) {
  const dir = mkdtempSync(join(tmpdir(), "auto-apply-qualities-"));
  try {
    const child = Bun.spawnSync([process.execPath, "--eval", prelude + body + "\ndb.close();"], {
      cwd: join(import.meta.dir, ".."),
      env: { ...process.env, AUTO_APPLY_DATA: dir, AUTO_APPLY_PROFILE: join(dir, "profile") },
      stdout: "pipe",
      stderr: "pipe",
    });
    if (child.exitCode !== 0) throw new Error(`Quality facet scenario failed (${child.exitCode}):\n${child.stdout.toString()}\n${child.stderr.toString()}`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe("recorded quality facets", () => {
  it("uses explicit yes answers from each row's active phase, normalizes labels and deduplicates jobs", () => {
    scenario(`
      const first = job(JSON.stringify([
        { key: 'real.platform_scale', phase: 'real', label: '  Platform scale  ', answer: 'yes', evidence: 'recorded' },
        { key: 'real.platform_scale', phase: 'real', label: 'Platform scale', answer: 'yes' },
        { key: 'real.deep_experience', phase: 'real', answer: 'yes' },
        { key: 'real.not_yes', phase: 'real', label: 'No', answer: 'no' },
        { key: 'real.unclear', phase: 'real', label: 'Unclear', answer: 'unclear' },
        { key: 'practice.wrong_phase', phase: 'practice', label: 'Wrong phase', answer: 'yes' },
        { key: 'unknown.future', phase: 'unknown', label: 'Unknown', answer: 'yes' },
        { key: 'real.bad_answer', phase: 'real', label: 'Bad answer', answer: 'YES' },
        { phase: 'real', label: 'Missing key', answer: 'yes' },
        { key: 'real.malformed', phase: 'real', label: 17, answer: 'yes' },
        null,
      ]));
      const second = job(JSON.stringify([{ key: 'real.platform_scale', phase: 'real', label: 'Platform scale', answer: 'yes' }]));
      const practice = job(JSON.stringify([
        { key: 'practice.platform_scale', phase: 'practice', label: 'Platform scale', answer: 'yes' },
        { key: 'real.other_phase', phase: 'real', label: 'Other phase', answer: 'yes' },
      ]), JSON.stringify({ version: 4, target: 'no', employerEvidence: 'not target', agentNative: 'yes', agentNativeEvidence: 'evidence', listed: null, against: 'k' }));
      const malformed = job('{ broken json');
      const facets = assessedFacets([
        { id: first, rubric: 'real' }, { id: second, rubric: 'real' }, { id: practice, rubric: 'practice' }, { id: malformed, rubric: 'real' },
      ], []);
      assert.deepEqual(facets.map(({ key, label }) => [key, label]), [
        ['quality:deep experience', 'deep experience'],
        ['quality:Platform scale', 'Platform scale'],
      ]);
      assert.deepEqual([...facets.find(f => f.label === 'Platform scale').ids].sort((a, b) => a - b), [first, second, practice]);
      assert.deepEqual([...facets.find(f => f.label === 'deep experience').ids], [first]);
    `);
  });

  it("retains only bounded requested quality keys at zero count and batches more than 100 view rows", () => {
    scenario(`
      const rows = [];
      for (let i = 0; i < 300; i++) {
        const checklist = i === 299 ? JSON.stringify([{ key: 'practice.legacy_item', answer: 'yes' }]) : null;
        const id = job(checklist);
        rows.push({ id, rubric: 'practice' });
      }
      const facets = assessedFacets(rows, ['quality:old bookmark', 'quality:' + 'x'.repeat(201), 'remote', 'quality:']);
      assert.deepEqual(facets.map(f => [f.key, f.label, [...f.ids]]), [
        ['quality:legacy item', 'legacy item', [300]],
        ['quality:old bookmark', 'old bookmark', []],
      ]);
    `);
  });
  it("combines a quality key with other filters and keeps stale keys restrictive", () => {
    scenario(`
      const yes = JSON.stringify([{ key: 'real.scale', phase: 'real', label: 'Scale', answer: 'yes', evidence: 'evidence' }]);
      const no = JSON.stringify([{ key: 'real.scale', phase: 'real', label: 'Scale', answer: 'no', evidence: 'evidence' }]);
      const wanted = job(yes); db.query("UPDATE jobs SET score = 90 WHERE id = ?").run(wanted);
      const low = job(yes); db.query("UPDATE jobs SET score = 70 WHERE id = ?").run(low);
      const unqualified = job(no); db.query("UPDATE jobs SET score = 90 WHERE id = ?").run(unqualified);
      const combined = listJobs({ view: 'held', filters: ['top', 'quality:Scale'] });
      assert.deepEqual(combined.rows.map(row => row.id), [wanted]);
      assert.equal(combined.filters.find(filter => filter.key === 'quality:Scale').count, 1);
      assert.equal('checklist' in combined.rows[0], false);
      const stale = listJobs({ view: 'held', filters: ['top', 'quality:Former criterion'] });
      assert.equal(stale.total, 0);
      assert.deepEqual(stale.filters.find(filter => filter.key === 'quality:Former criterion'), {
        key: 'quality:Former criterion', label: 'Former criterion', count: 0,
      });
    `);
  });
});
