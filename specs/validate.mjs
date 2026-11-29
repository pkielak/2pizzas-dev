// specs/validate.mjs — deterministic spec gate (no LLM).
//
// Part of check.sh (issue #42, work item 3): validates every feature spec in
// specs/ mechanically —
//   1. file name is <issue#>-<slug>.md (TEMPLATE.md / SDD.md are exempt),
//   2. every required section is present (derived from TEMPLATE.md, so the
//      template stays the single source of truth),
//   3. the `Status:` line is in the lifecycle draft → approved →
//      implemented → superseded,
//   4. an `implemented` spec has real acceptance criteria in its Behavior
//      contract (numbered items, not the template's `1. …` placeholder).
//
// CLI:  node specs/validate.mjs   (exit 1 on any violation)
// The test suite is specs/validate.test.mjs (node --test).

import { readFileSync, readdirSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';

export const STATUSES = ['draft', 'approved', 'implemented', 'superseded'];
export const SPEC_NAME = /^\d+-[a-z0-9-]+\.md$/;
const EXEMPT = new Set(['TEMPLATE.md', 'SDD.md']);

// Required sections = the `## ` headings of TEMPLATE.md, in order.
export function templateSections(templateText) {
  return [...templateText.matchAll(/^## (.+)$/gm)].map((m) => m[1].trim());
}

// Body of one `## name` section (up to the next `## ` heading), or null.
function sectionBody(text, name) {
  const out = [];
  let on = false;
  for (const line of text.split('\n')) {
    if (/^## /.test(line)) {
      if (on) break;
      on = line.trim() === `## ${name}`;
      continue;
    }
    if (on) out.push(line);
  }
  return on ? out.join('\n') : null;
}

// A real acceptance criterion: a numbered line whose content is not empty
// and not just the template placeholder dots.
function hasCriteria(body) {
  return [...body.matchAll(/^\s*\d+\.\s*(.+)$/gm)].some((m) => {
    const t = m[1].trim();
    return t.length > 0 && !/^…+$/.test(t);
  });
}

// Content checks for one spec. `required` is the section list (from the
// template). Returns a list of human-readable violations (empty = valid).
export function validateSpec(text, required) {
  const errors = [];
  const have = new Set([...text.matchAll(/^## (.+)$/gm)].map((m) => m[1].trim()));
  for (const s of required) {
    if (!have.has(s)) errors.push(`missing section "## ${s}"`);
  }

  const st = text.match(/^Status:\s*(\S+)\s*$/m);
  if (!st) {
    errors.push('missing "Status: <value>" line');
  } else if (!STATUSES.includes(st[1])) {
    errors.push(`status "${st[1]}" not in ${STATUSES.join(' → ')}`);
  } else if (st[1] === 'implemented') {
    const bc = sectionBody(text, 'Behavior contract');
    if (bc === null) {
      errors.push('status is implemented but there is no "## Behavior contract" section');
    } else if (!hasCriteria(bc)) {
      errors.push('status is implemented but the Behavior contract has no acceptance criteria (numbered items)');
    }
  }
  return errors;
}

// Name + content checks for one file.
export function validateFile(name, text, required) {
  const errors = [];
  if (!SPEC_NAME.test(name)) {
    errors.push(`file name must be <issue#>-<slug>.md (got "${name}")`);
  }
  return errors.concat(validateSpec(text, required));
}

// CLI entry: validate every specs/*.md except the process docs.
export function main() {
  const dir = fileURLToPath(new URL('.', import.meta.url));
  const required = templateSections(readFileSync(`${dir}TEMPLATE.md`, 'utf8'));
  let n = 0;
  let bad = 0;
  for (const name of readdirSync(dir).sort()) {
    if (!name.endsWith('.md') || EXEMPT.has(name)) continue;
    n += 1;
    const errs = validateFile(name, readFileSync(`${dir}${name}`, 'utf8'), required);
    if (errs.length) {
      bad += 1;
      for (const e of errs) console.error(`specs/${name}: ${e}`);
    }
  }
  if (bad) {
    console.error(`specs: ${bad} of ${n} spec file(s) invalid`);
    process.exit(1);
  }
  console.log(`specs: ${n} spec file(s) valid`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main();
}
