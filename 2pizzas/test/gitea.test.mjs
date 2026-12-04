// gitea.test.mjs — the pagination helper: Gitea's `limit` caps a single
// page, so a repo with >50 open PRs/issues must be read across pages
// (a partial list would let a milestone be judged complete, or a release
// PR be missed, from a truncated fetch).
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { apiList } from '../gitea.mjs';

test('apiList: pages through until a short page (no partial-list truncation)', async () => {
  const pages = [
    Array.from({ length: 50 }, (_, i) => ({ n: i })),      // full page
    Array.from({ length: 3 }, (_, i) => ({ n: 50 + i })),  // short page → stop
  ];
  let calls = 0;
  const get = async (p) => {
    calls++;
    assert.match(p, /limit=50&page=\d+/);
    return pages[Math.min(calls - 1, pages.length - 1)];
  };
  const all = await apiList('/x?state=open', {}, get);
  assert.equal(all.length, 53);
  assert.equal(all[0].n, 0);
  assert.equal(all[52].n, 52);
});

test('apiList: a single short page returns just that page', async () => {
  const get = async () => [{ n: 1 }, { n: 2 }];
  const all = await apiList('/x?state=all', {}, get);
  assert.equal(all.length, 2);
});

test('apiList: an empty first page → empty result (no fetch loop)', async () => {
  const get = async () => [];
  const all = await apiList('/x', {}, get);
  assert.deepEqual(all, []);
});
