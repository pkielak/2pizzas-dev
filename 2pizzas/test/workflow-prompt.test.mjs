// workflow-prompt.test.mjs — workflow selection (issue #42, phase 6): the
// chat supervisor must PROPOSE a workflow (fresh repo → SDD, mature repo →
// TDD), record the choice in the issue, and let the user confirm/override
// before delegating. The agent task prompt must implement per the SELECTED
// workflow (issue field > WORKFLOW.md repo default; SDD → spec-then-code,
// TDD → test-then-code). prompts.mjs is side-effect-free, so the prompts are
// testable here (same style as chat-prompt.test.mjs).
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { chatSystemPrompt, commentPrompt } from '../prompts.mjs';

const base = {
  piLogin: 'pi',
  opencodeLogin: 'opencode',
  chatGiteaToken: '',
  chatLogin: 'chat',
};

test('chat prompt proposes a workflow by repo maturity', () => {
  const p = chatSystemPrompt(base);
  // fresh project → spec-first (SDD)
  assert.match(p, /fresh/i);
  assert.match(p, /SDD/i);
  // mature project (tests + CI) → test-first (TDD)
  assert.match(p, /mature/i);
  assert.match(p, /TDD/i);
});

test('chat prompt records the choice in the issue and lets the user override', () => {
  const p = chatSystemPrompt(base);
  // the proposed workflow goes INTO the issue it drafts…
  assert.match(p, /issue/i);
  // …and the user confirms or changes it before implementation starts…
  assert.match(p, /confirm|override/i);
  // …and it is user-chosen, not forced
  assert.match(p, /user/i);
});

test('chat prompt names WORKFLOW.md as the repo default', () => {
  const p = chatSystemPrompt(base);
  assert.match(p, /WORKFLOW\.md/);
});

test('agent task prompt implements per the selected workflow', () => {
  const p = commentPrompt({
    issue: 42,
    title: 'feat: add workflow selection',
    body: 'do the thing',
    isPull: false,
    request: 'lets do it',
  });
  // read WORKFLOW.md (the repo default)…
  assert.match(p, /WORKFLOW\.md/);
  // …and the issue field wins over the repo default…
  assert.match(p, /precedence|issue .*default|default .*issue|first/i);
  // SDD → spec approved before code…
  assert.match(p, /SDD/i);
  // TDD → failing test first
  assert.match(p, /TDD/i);
});
