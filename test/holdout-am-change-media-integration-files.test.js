// Holdout (AC6): the repo copies of the workflow instructions ask for before/after pictures when the brief has a UI TARGET.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { REPO } from './holdout-am-change-media-helpers.js';

const read = (rel) => fs.readFileSync(path.join(REPO, 'integration', 'claude-files', rel), 'utf8');
const LEAD = 'agents/fable-lead.md';
const SKILL = 'skills/fable-workflow/SKILL.md';
const around = (t) => { const i = t.indexOf('attach_media'); return i < 0 ? '' : t.slice(Math.max(0, i - 900), i + 900); };

for (const rel of [LEAD, SKILL]) {
  test(`AC6 ${rel}: with a UI TARGET the lead or verifier attaches before/after screenshots or a short recording with attach_media before the report, and says so`, () => {
    const t = read(rel);
    assert.match(t, /attach_media/);
    const near = around(t);
    assert.match(near, /UI TARGET/, 'the paragraph does not tie the pictures to a UI TARGET');
    assert.match(near, /screenshot/i);
    assert.match(near, /before/i);
    assert.match(near, /after/i);
    assert.match(near, /recording/i);
    assert.match(near, /report/i);
  });
}

test('AC6 CHANGES.md mentions the new step and no file mentions the old product name', () => {
  assert.match(read('CHANGES.md'), /attach_media|screenshot/i);
  for (const rel of [LEAD, SKILL, 'skills/fable-workflow/tracking.md', 'CHANGES.md']) {
    assert.equal(/Fable Radar/i.test(read(rel)), false, rel);
  }
});

test('AC6 the new paragraph does not tell an agent to run integrate install', () => {
  for (const rel of [LEAD, SKILL]) {
    assert.notEqual(around(read(rel)), '', `${rel} has no attach_media paragraph`);
    assert.equal(/integrate install/i.test(around(read(rel))), false, rel);
  }
});
