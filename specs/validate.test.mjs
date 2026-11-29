// Tests for specs/validate.mjs — the deterministic spec gate (no LLM).
// Run: node --test specs/validate.test.mjs (check.sh picks it up via *.test.mjs)
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  STATUSES,
  templateSections,
  validateSpec,
  validateFile,
} from './validate.mjs';

const TEMPLATE = readFileSync(new URL('./TEMPLATE.md', import.meta.url), 'utf8');

// The gate derives the required sections from TEMPLATE.md itself — the
// template is the single source of truth, so editing it updates the gate.
const REQUIRED = templateSections(TEMPLATE);

test('templateSections: TEMPLATE.md carries the expected sections in order', () => {
  assert.deepEqual(REQUIRED, [
    'Problem',
    'Requirements',
    'Goals',
    'Non-goals',
    'Behavior contract',
    'Design',
    'Task plan',
    'Edge cases',
    'Open questions',
    'Status',
  ]);
});

test('STATUSES is the lifecycle, in order', () => {
  assert.deepEqual(STATUSES, ['draft', 'approved', 'implemented', 'superseded']);
});

// Build a spec with every required section; `overrides` maps section name →
// body (use '' for an empty body).
function makeSpec(overrides = {}) {
  return REQUIRED.map((s) => {
    const body = s in overrides ? overrides[s] : `1. real content for ${s}`;
    return `## ${s}\n\n${body}\n`;
  }).join('\n');
}

test('a complete draft spec passes', () => {
  const spec = makeSpec({ Status: 'Status: draft' });
  assert.deepEqual(validateSpec(spec, REQUIRED), []);
});

test('a missing section is reported by name', () => {
  const spec = makeSpec({ 'Behavior contract': null }).replace(
    /## Behavior contract\n\n[\s\S]*?(?=\n## )/,
    '',
  );
  const errs = validateSpec(spec, REQUIRED);
  assert.ok(errs.some((e) => e.includes('Behavior contract')), errs.join('; '));
});

test('a missing Status line is reported', () => {
  const spec = makeSpec({ Status: null }).replace(/## Status\n\n[\s\S]*$/, '');
  const errs = validateSpec(spec, REQUIRED);
  assert.ok(errs.some((e) => /status/i.test(e)), errs.join('; '));
});

test('a Status value outside the lifecycle is reported', () => {
  const spec = makeSpec({ Status: 'Status: done' });
  const errs = validateSpec(spec, REQUIRED);
  assert.ok(errs.some((e) => e.includes('done')), errs.join('; '));
});

test('every allowed status value is accepted', () => {
  for (const s of STATUSES) {
    // `implemented` also needs real acceptance criteria
    const spec = makeSpec({ Status: `Status: ${s}` });
    assert.deepEqual(validateSpec(spec, REQUIRED), [], `status ${s}`);
  }
});

test('implemented without acceptance criteria fails', () => {
  const spec = makeSpec({
    Status: 'Status: implemented',
    'Behavior contract': '',
  });
  const errs = validateSpec(spec, REQUIRED);
  assert.ok(errs.some((e) => /behavior contract/i.test(e)), errs.join('; '));
});

test('implemented with only the template placeholder fails', () => {
  const spec = makeSpec({
    Status: 'Status: implemented',
    'Behavior contract': '1. …\n2. …',
  });
  const errs = validateSpec(spec, REQUIRED);
  assert.ok(errs.some((e) => /behavior contract/i.test(e)), errs.join('; '));
});

test('implemented with real numbered criteria passes', () => {
  const spec = makeSpec({
    Status: 'Status: implemented',
    'Behavior contract': '1. `GET /x` returns `{ ok: true }`.\n2. A 404 stays a 404.',
  });
  assert.deepEqual(validateSpec(spec, REQUIRED), []);
});

test('draft with an empty Behavior contract passes (criteria only required once implemented)', () => {
  const spec = makeSpec({ Status: 'Status: draft', 'Behavior contract': '' });
  assert.deepEqual(validateSpec(spec, REQUIRED), []);
});

test('validateFile: a spec name must be <issue#>-<slug>.md', () => {
  const spec = makeSpec({ Status: 'Status: draft' });
  assert.deepEqual(validateFile('34-board-kanban.md', spec, REQUIRED), []);
  assert.ok(validateFile('notes.md', spec, REQUIRED).length > 0);
  assert.ok(validateFile('42-spec gate.md', spec, REQUIRED).length > 0);
  assert.ok(validateFile('board-kanban.md', spec, REQUIRED).length > 0);
});
