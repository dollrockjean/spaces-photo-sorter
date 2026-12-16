// loadGis in drive.js with a fake window and document: one script at a time, failures allow a retry.
// The module keeps one load in flight, so each test ends by failing its last load (clears it); the onload test is last.
import test, { afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { loadGis } from '../drive.js';

function fakeDom() {
  const scripts = [];
  globalThis.window = {};
  globalThis.document = { createElement: () => ({}), head: { appendChild: (s) => scripts.push(s) } };
  return scripts;
}

afterEach(() => { delete globalThis.window; delete globalThis.document; });

test('two calls while loading add one script and share the promise', async () => {
  const scripts = fakeDom();
  const p1 = loadGis();
  const p2 = loadGis();
  assert.equal(scripts.length, 1);
  assert.equal(p1, p2);
  scripts[0].onerror();
  await assert.rejects(p1, /Could not load Google sign-in/);
});

test('a script error rejects with plain words and the next call loads again', async () => {
  const scripts = fakeDom();
  const p = loadGis();
  scripts[0].onerror();
  await assert.rejects(p, /Could not load Google sign-in/);
  const p2 = loadGis();
  assert.equal(scripts.length, 2);
  scripts[1].onerror();
  await assert.rejects(p2, /Could not load Google sign-in/);
});

test('a script that never answers times out and the next call tries again', async () => {
  const scripts = fakeDom();
  await assert.rejects(loadGis(20), /Google sign-in did not load/);
  const p2 = loadGis(20);
  assert.equal(scripts.length, 2);
  await assert.rejects(p2, /Google sign-in did not load/);
});

test('when Google is already there nothing is added', async () => {
  const scripts = fakeDom();
  window.google = { accounts: { oauth2: {} } };
  await loadGis();
  assert.equal(scripts.length, 0);
});

test('a script that loads but is not Google sign-in is not kept: plain words, and the next call loads again', async () => {
  const scripts = fakeDom();
  let removed = 0;
  const p = loadGis();
  scripts[0].remove = () => { removed += 1; };
  scripts[0].onload(); // window.google never appeared
  await assert.rejects(p, /Google sign-in was blocked/);
  assert.equal(removed, 1);
  const p2 = loadGis();
  assert.equal(scripts.length, 2);
  scripts[1].onerror();
  await assert.rejects(p2, /Could not load Google sign-in/);
});

test('the script loading resolves the promise', async () => {
  const scripts = fakeDom();
  const p = loadGis();
  window.google = { accounts: { oauth2: {} } }; // what Google's script defines
  scripts[0].onload();
  await p;
  assert.equal(scripts.length, 1);
});
