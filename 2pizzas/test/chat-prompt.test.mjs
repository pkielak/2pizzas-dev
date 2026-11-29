// chat-prompt.test.mjs — the chat system prompt (issue #42, step 5) must
// carry the SDD guidance: where specs live, the template, drafting from a
// natural-language request (question pool), VERIFICATION with a local
// read-only clone + ./check.sh, and delegation to @agent tasks (chat cannot
// push). prompts.mjs is side-effect-free, so the prompt is testable here.
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { chatSystemPrompt } from '../prompts.mjs';

const base = {
  piLogin: 'pi',
  opencodeLogin: 'opencode',
  chatGiteaToken: '',
  chatLogin: 'chat',
};

test('chat prompt names where the specs live', () => {
  const p = chatSystemPrompt(base);
  assert.match(p, /specs\/SDD\.md/);
  assert.match(p, /specs\/TEMPLATE\.md/);
});

test('chat prompt drafts specs from the question pool, not guesses', () => {
  const p = chatSystemPrompt(base);
  assert.match(p, /question pool/i);
  assert.match(p, /requirements/i);
  assert.match(p, /behavior contract/i);
});

test('chat prompt verifies with a local clone + ./check.sh', () => {
  const p = chatSystemPrompt(base);
  // it must clone to ground the spec in the real repo state…
  assert.match(p, /git clone/);
  // …and run the gate locally before claiming it is green…
  assert.match(p, /\.\/check\.sh/);
  // …and the clone is read-only (no modifying, no pushing from it)
  assert.match(p, /read-only|READ-ONLY|never modify/i);
});

test('chat prompt delegates implementation to @agent and never pushes', () => {
  const p = chatSystemPrompt(base);
  assert.match(p, /@pi\b/);
  assert.match(p, /@opencode\b/);
  assert.match(p, /do not implement|you do not implement/i);
  assert.match(p, /push/i);
});

test('chat prompt: small fixes skip the spec', () => {
  const p = chatSystemPrompt(base);
  assert.match(p, /one-paragraph/i);
});

test('chat prompt: Gitea token variant adds the access section', () => {
  const withTok = chatSystemPrompt({ ...base, chatGiteaToken: 'tok' });
  assert.match(withTok, /Gitea access/);
  assert.match(withTok, /"chat"/);
  assert.match(withTok, /permission denied/);
  const noTok = chatSystemPrompt(base);
  assert.match(noTok, /no write access/i);
  assert.doesNotMatch(noTok, /Gitea access/);
});
