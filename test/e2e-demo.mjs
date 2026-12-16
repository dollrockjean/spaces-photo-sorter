// Headless end-to-end test of the demo mode (?demo=1). Uses the in-memory fake Drive only.
// Run: npm run test:e2e   (needs Microsoft Edge installed; no browser download, no visible window)
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.json': 'application/json',
};

const BASE = 'SDH Project Photos';
const SORTED = `${BASE} > Sorted (Website Ready)`;
const JACH = 'Jachowicz – 123 Main St, Pullman MI';
const PATRICK = `${BASE} > Pictures To Sort > Patrick (Photos to Sort)`;

let server;
let browser;
let page;
let origin;
const problems = []; // console errors + page errors
const overflowSeen = []; // cut-off text findings

before(async () => {
  server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    let rel = decodeURIComponent(url.pathname);
    if (rel === '/') rel = '/index.html';
    if (rel === '/favicon.ico') { res.writeHead(204); res.end(); return; }
    const file = path.resolve(ROOT, `.${rel}`);
    if (!file.startsWith(ROOT + path.sep) || !fs.existsSync(file) || !fs.statSync(file).isFile()) {
      res.writeHead(404); res.end('not found'); return;
    }
    res.writeHead(200, { 'content-type': MIME[path.extname(file)] || 'application/octet-stream' });
    fs.createReadStream(file).pipe(res);
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  origin = `http://127.0.0.1:${server.address().port}`;

  browser = await chromium.launch({ channel: 'msedge', headless: true, args: ['--mute-audio', '--disable-gpu'] });
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 }, reducedMotion: 'reduce' /* the Move button pulses on purpose; this stops it so clicks land */ });
  page = await ctx.newPage();
  page.on('console', (m) => { if (m.type() === 'error') problems.push(`console: ${m.text()}`); });
  page.on('pageerror', (e) => problems.push(`pageerror: ${e.message}`));
  page.on('dialog', (d) => d.accept()); // the Undo confirm()
  // No real network: the Google Fonts stylesheet is answered with an empty file.
  await page.route(/^https?:\/\/(?!127\.0\.0\.1)/, (r) => r.fulfill({ status: 200, contentType: 'text/css', body: '' }));
}, { timeout: 30000 });

after(async () => {
  await browser?.close();
  await new Promise((r) => (server ? server.close(r) : r()));
});

/* ---------- helpers ---------- */
const reEsc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const tile = (name) => page.locator('#grid .photo').filter({ has: page.locator('.fname', { hasText: new RegExp(`^${reEsc(name)}$`) }) });

// Where a node sits in the fake Drive: { name, dir } with dir like "A > B > C".
const where = (id) => page.evaluate((nid) => {
  const nodes = window.__sorter.state.be.nodes;
  const n = nodes.get(nid);
  if (!n) return null;
  const dir = [];
  let c = nodes.get(n.parent);
  while (c) { dir.unshift(c.name); c = nodes.get(c.parent); }
  return { name: n.name, dir: dir.join(' > ') };
}, id);

const idOf = (name) => page.evaluate((nm) => {
  for (const n of window.__sorter.state.be.nodes.values()) if (!n.folder && n.name === nm) return n.id;
  return null;
}, name);

const folderPaths = () => page.evaluate(() => {
  const nodes = window.__sorter.state.be.nodes;
  return [...nodes.values()].filter((n) => n.folder).map((n) => {
    const dir = [n.name];
    let c = nodes.get(n.parent);
    while (c) { dir.unshift(c.name); c = nodes.get(c.parent); }
    return dir.join(' > ');
  });
});

async function checkOverflow(label, pg = page) {
  const found = await pg.evaluate(() => {
    const out = [];
    const sel = 'button,label,input,select,.fname,.tag,.lbl,h1,h2,h3,.count,.path span,.fname-out,.rv-group li span,.hint';
    for (const el of document.querySelectorAll(sel)) {
      const r = el.getBoundingClientRect();
      const cs = getComputedStyle(el);
      if (!r.width || !r.height || cs.visibility === 'hidden' || cs.display === 'inline') continue;
      if (el.clientWidth > 0 && el.scrollWidth > el.clientWidth + 1) {
        const clips = cs.overflowX !== 'visible' || cs.textOverflow === 'ellipsis';
        if (clips) {
          out.push({
            tag: el.tagName.toLowerCase(),
            cls: el.className,
            text: (el.value || el.textContent || '').trim().slice(0, 60),
          });
        }
      }
    }
    return out;
  });
  found.forEach((f) => overflowSeen.push({ screen: label, ...f }));
}

async function pickPhotos(names) {
  for (const n of names) await tile(n).click();
  await page.waitForFunction((k) => document.querySelector('#count').textContent.startsWith(`${k} photo`), names.length);
}

async function setFinished({ client, newClient, type, version }) {
  await page.click('[data-mode="finished"]');
  if (version) await page.click(`[data-version="${version}"]`);
  if (newClient) {
    await page.selectOption('#clientSel', '__new');
    await page.fill('#newName', newClient.name);
    await page.fill('#newAddr', newClient.addr);
  } else {
    await page.selectOption('#clientSel', { label: client });
  }
  await page.click(`[data-type="${type}"]`);
}

async function category(folder) {
  await page.click(`[data-folder="${folder}"]`);
  await page.locator('#stagedBar').waitFor({ state: 'visible' });
}

// Press "Move these photos now", read the review list, apply, wait for Done, close.
async function reviewAndMove() {
  await page.click('#reviewBtn');
  await page.locator('#rvApply').waitFor({ state: 'visible' });
  const reviewText = await page.locator('#rvList').innerText();
  await checkOverflow('review dialog');
  await page.click('#rvApply');
  await page.waitForFunction(() => /^Done\./.test(document.querySelector('#rvProgress').textContent));
  await checkOverflow('review done');
  await page.click('#rvCancel');
  await page.locator('#review').waitFor({ state: 'hidden' });
  return reviewText;
}

async function openPatrick() {
  await page.locator('#crumbs button', { hasText: 'Pictures To Sort' }).click();
  await page.locator('#grid .pickgrid button', { hasText: 'Patrick (Photos to Sort)' }).click();
  await page.locator('#grid .photo').first().waitFor();
}

/* ---------- tests (run in order, they share one page) ---------- */
test('demo opens on the folder picker, then Patrick shows 19 tiles', { timeout: 60000 }, async () => {
  await page.goto(`${origin}/index.html?demo=1`);
  await page.locator('#app').waitFor({ state: 'visible' });
  await page.locator('#grid .pickgrid').waitFor();
  assert.match(await page.locator('#demoBanner').innerText(), /Demo mode/);
  await checkOverflow('folder picker');
  await page.locator('#grid .pickgrid button', { hasText: 'Patrick (Photos to Sort)' }).click();
  await page.locator('#grid .photo').first().waitFor();
  assert.equal(await page.locator('#grid .photo').count(), 19);
  assert.match(await page.locator('#folderCount').innerText(), /^19 photos here/);
  await checkOverflow('photo grid');
});

test('a) three photos go to Jachowicz > Main House > Interior > Kitchen, numbered after _01/_02', async () => {
  const names = ['IMG_4001.jpg', 'IMG_4002.jpg', 'IMG_4017.JPG'];
  const ids = await Promise.all(names.map(idOf));
  await pickPhotos(names);
  await setFinished({ client: JACH, type: 'Main House' });
  await checkOverflow('panel, finished mode');
  await category('Kitchen');
  assert.match(await page.locator('#stagedText').innerText(), /^3 photos labeled but NOT moved yet/);
  // nothing has moved before the button is pressed
  assert.equal((await where(ids[0])).dir, PATRICK);
  await checkOverflow('staged bar');
  const review = await reviewAndMove();
  assert.match(review, /Jachowicz_MainHouse_Kitchen_03\.jpg/);
  const dir = `${SORTED} > ${JACH} > Main House > Interior > Kitchen`;
  assert.deepEqual(await where(ids[0]), { name: 'Jachowicz_MainHouse_Kitchen_03.jpg', dir });
  assert.deepEqual(await where(ids[1]), { name: 'Jachowicz_MainHouse_Kitchen_04.jpg', dir });
  assert.deepEqual(await where(ids[2]), { name: 'Jachowicz_MainHouse_Kitchen_05.jpg', dir }); // .JPG -> .jpg
  assert.equal(await tile('IMG_4001.jpg').count(), 0, 'moved photo is gone from the grid');
  assert.match(await page.locator('#folderCount').innerText(), /^16 photos here/);
  assert.equal(await page.locator('#undoBtn').innerText(), 'Undo last batch (3)');
});

test('b) a brand-new client gets its folder inside Sorted (Website Ready)', async () => {
  const names = ['IMG_4003.jpg', 'IMG_4004.jpg'];
  const ids = await Promise.all(names.map(idOf));
  await pickPhotos(names);
  await setFinished({ newClient: { name: 'Garcia', addr: '9 Oak Ln, Holland MI' }, type: 'Cottage' });
  await checkOverflow('panel, new client');
  await category('Bedrooms');
  await reviewAndMove();
  const clientDir = 'Garcia – 9 Oak Ln, Holland MI';
  const dir = `${SORTED} > ${clientDir} > Cottage > Interior > Bedrooms`;
  assert.ok((await folderPaths()).includes(`${SORTED} > ${clientDir}`), 'new client folder created');
  assert.deepEqual(await where(ids[0]), { name: 'Garcia_Cottage_Bedrooms_01.jpg', dir });
  assert.deepEqual(await where(ids[1]), { name: 'Garcia_Cottage_Bedrooms_02.jpg', dir });
});

test('f) Undo puts the photos back with their old names (created folders stay)', async () => {
  // The two photos were renamed in b), so find them by their new names.
  const g1 = await idOf('Garcia_Cottage_Bedrooms_01.jpg');
  const g2 = await idOf('Garcia_Cottage_Bedrooms_02.jpg');
  assert.ok(g1 && g2);
  assert.equal(await page.locator('#undoBtn').innerText(), 'Undo last batch (2)');
  await page.click('#undoBtn');
  await page.waitForFunction(() => document.querySelector('#status').textContent.startsWith('Undo finished'));
  assert.match(await page.locator('#status').textContent(), /Undo finished\. 2 photos are back\./);
  assert.deepEqual(await where(g1), { name: 'IMG_4003.jpg', dir: PATRICK });
  assert.deepEqual(await where(g2), { name: 'IMG_4004.jpg', dir: PATRICK });
  assert.equal(await tile('IMG_4003.jpg').count(), 1, 'photo is back in the grid');
  // Undo moves files only; the Garcia folder tree is left in place.
  assert.ok((await folderPaths()).includes(`${SORTED} > Garcia – 9 Oak Ln, Holland MI`));
  // The earlier Jachowicz batch is now the one Undo would act on.
  assert.equal(await page.locator('#undoBtn').innerText(), 'Undo last batch (3)');
});

test('d) construction photos go to Unfinished Projects with names unchanged', async () => {
  const names = ['IMG_4005.jpg', 'IMG_4006.jpg'];
  const ids = await Promise.all(names.map(idOf));
  await pickPhotos(names);
  await page.click('[data-mode="construction"]');
  await page.selectOption('#conSel', { label: 'CONLEY PROJECT' });
  await checkOverflow('panel, construction mode');
  await page.click('#conGo');
  await page.locator('#stagedBar').waitFor({ state: 'visible' });
  await reviewAndMove();
  const dir = `${BASE} > Unfinished Projects > CONLEY PROJECT`;
  assert.deepEqual(await where(ids[0]), { name: 'IMG_4005.jpg', dir });
  assert.deepEqual(await where(ids[1]), { name: 'IMG_4006.jpg', dir });
});

test('e) Unknown moves nothing', async () => {
  const id = await idOf('IMG_4007.jpg');
  await pickPhotos(['IMG_4007.jpg']);
  await page.click('[data-mode="unknown"]');
  await checkOverflow('panel, unknown mode');
  await page.click('#unkGo');
  assert.equal((await tile('IMG_4007.jpg').locator('.tag').innerText()).trim(), 'Unknown');
  // Only unknown photos are labeled, so there is nothing to move and no review button.
  await page.locator('#stagedBar').waitFor({ state: 'hidden' });
  assert.deepEqual(await where(id), { name: 'IMG_4007.jpg', dir: PATRICK });
  // clear the label so nothing stays staged
  await tile('IMG_4007.jpg').click();
  await page.click('#unlabel');
  assert.equal(await tile('IMG_4007.jpg').locator('.tag').isHidden(), true);
  // "Remove label" keeps the photo selected; clear it so the next test starts with nothing selected.
  await page.click('#selNone');
  await page.waitForFunction(() => document.querySelector('#count').textContent === 'Select photos to label them');
});

test('g) the video tile can be selected and sorted as Drone Video', async () => {
  const id = await idOf('DJI_0231.MP4');
  // "Open in Drive" must be a real, Tab-reachable link: has an href and is not nested in a button.
  const link = await page.evaluate(() => {
    const a = document.querySelector('#grid a.open');
    return a && { href: a.getAttribute('href'), inButton: !!a.closest('button'), nestedInGrid: document.querySelectorAll('#grid button a').length, tabindex: a.tabIndex };
  });
  assert.ok(link, 'video tile has an Open in Drive link');
  assert.ok(link.href, 'link has an href');
  assert.equal(link.inButton, false);
  assert.equal(link.nestedInGrid, 0, 'no <a> inside any <button> in the grid');
  assert.ok(link.tabindex >= 0, 'link is keyboard-focusable');
  // The link must be visible and not covered by anything (the hit test at its centre returns the link itself).
  const openLink = page.locator('#grid a.open').first();
  assert.equal(await openLink.isVisible(), true, 'Open in Drive link is visible');
  await openLink.scrollIntoViewIfNeeded();
  const topmost = await openLink.evaluate((a) => {
    const r = a.getBoundingClientRect();
    return document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2) === a;
  });
  assert.equal(topmost, true, 'nothing covers the Open in Drive link');
  // Clicking the link must not select or unselect the photo. Navigation is blocked so no new tab opens.
  const selectedBefore = await page.locator('#grid .photo.sel').count();
  await openLink.evaluate((a) => a.addEventListener('click', (e) => e.preventDefault()));
  await openLink.click();
  assert.equal(await page.locator('#grid .photo.sel').count(), selectedBefore, 'clicking Open in Drive does not change the selection');
  assert.match(await page.locator('#count').innerText(), /^Select photos to label them$/, 'selected-photo count is unchanged by the link click');
  await pickPhotos(['DJI_0231.MP4']);
  await setFinished({ client: JACH, type: 'Main House', version: 'web' });
  await category('Drone Video');
  await reviewAndMove();
  assert.deepEqual(await where(id), {
    name: 'Jachowicz_MainHouse_DroneVideo_01.mp4',
    dir: `${SORTED} > ${JACH} > Main House > Aerial > Drone Video`,
  });
});

test('c) the print folder goes to Sorted > Prints > client > type > room', async () => {
  const names = ['PRINT_7001.jpg', 'PRINT_7002.jpg', 'PRINT_7003.jpg', 'PRINT_7004.jpg'];
  const ids = await Promise.all(names.map(idOf));
  await page.locator('#crumbs button', { hasText: 'Pictures To Sort' }).click();
  await page.locator('#grid .pickgrid button', { hasText: 'Pool house - Print Photos' }).click();
  await page.locator('#grid .photo').first().waitFor();
  await page.click('#selAll');
  await page.waitForFunction(() => document.querySelector('#count').textContent.startsWith('4 photos'));
  await page.click('[data-mode="finished"]');
  // opening a folder with "print" in its name switches the version chip by itself
  assert.equal(await page.locator('[data-version="print"]').getAttribute('aria-pressed'), 'true');
  await setFinished({ client: JACH, type: 'Pool House' });
  assert.equal(await page.locator('[data-version="print"]').getAttribute('aria-pressed'), 'true');
  await category('Living Areas');
  await reviewAndMove();
  const dir = `${SORTED} > Prints > ${JACH} > Pool House > Interior > Living Areas`;
  for (let i = 0; i < 4; i += 1) {
    assert.deepEqual(await where(ids[i]), { name: `Jachowicz_PoolHouse_LivingAreas_0${i + 1}.jpg`, dir });
  }
});

test('phone width (375x812): no sideways scroll, Move bar does not cover the panel', { timeout: 60000 }, async () => {
  const ctx = await browser.newContext({ viewport: { width: 375, height: 812 }, reducedMotion: 'reduce' });
  const p = await ctx.newPage();
  try {
    await p.route(/^https?:\/\/(?!127\.0\.0\.1)/, (r) => r.fulfill({ status: 200, contentType: 'text/css', body: '' }));
    await p.goto(`${origin}/index.html?demo=1`);
    await p.locator('#grid .pickgrid').waitFor();
    await p.locator('#grid .pickgrid button', { hasText: 'Patrick (Photos to Sort)' }).click();
    await p.locator('#grid .photo').first().waitFor();
    await p.locator('#grid .photo').first().click();
    const noSideways = () => p.evaluate(() => ({ sw: document.documentElement.scrollWidth, iw: window.innerWidth }));
    let m = await noSideways();
    assert.ok(m.sw <= m.iw, `sideways scroll with a photo selected: ${m.sw} > ${m.iw}`);
    await p.click('[data-mode="finished"]');
    await p.selectOption('#clientSel', { label: JACH });
    await p.click('[data-type="Main House"]');
    await p.click('[data-folder="Kitchen"]');
    await p.locator('#stagedBar').waitFor({ state: 'visible' });
    m = await noSideways();
    assert.ok(m.sw <= m.iw, `sideways scroll with the Move bar showing: ${m.sw} > ${m.iw}`);
    await p.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight));
    const r = await p.evaluate(() => {
      const bar = document.querySelector('#stagedBar').getBoundingClientRect();
      const btns = [...document.querySelectorAll('#panel button')].filter((b) => b.getBoundingClientRect().height);
      const last = btns[btns.length - 1].getBoundingClientRect();
      return { barTop: bar.top, lastBottom: last.bottom };
    });
    assert.ok(r.lastBottom <= r.barTop + 1, `Move bar covers the panel's last button (bar top ${r.barTop}, button bottom ${r.lastBottom})`);
  } finally {
    await ctx.close();
  }
});

test('small phone width (320x568): no sideways scroll, no cut-off text, mode tabs fit', { timeout: 60000 }, async () => {
  const ctx = await browser.newContext({ viewport: { width: 320, height: 568 }, reducedMotion: 'reduce' });
  const p = await ctx.newPage();
  try {
    await p.route(/^https?:\/\/(?!127\.0\.0\.1)/, (r) => r.fulfill({ status: 200, contentType: 'text/css', body: '' }));
    await p.goto(`${origin}/index.html?demo=1`);
    await p.locator('#grid .pickgrid').waitFor();
    await p.locator('#grid .pickgrid button', { hasText: 'Patrick (Photos to Sort)' }).click();
    await p.locator('#grid .photo').first().waitFor();
    await p.locator('#grid .photo').first().click();
    await p.waitForFunction(() => document.querySelector('#count').textContent.startsWith('1 photo'));
    await checkOverflow('320px, photo grid and panel', p);
    for (const mode of ['construction', 'unknown', 'finished']) {
      await p.click(`[data-mode="${mode}"]`);
      await checkOverflow(`320px, ${mode} mode`, p);
    }
    const m = await p.evaluate(() => ({ sw: document.documentElement.scrollWidth, iw: window.innerWidth }));
    assert.ok(m.sw <= m.iw, `sideways scroll at 320px: ${m.sw} > ${m.iw}`);
    assert.equal(await p.locator('#signoutBtn').isVisible(), true, 'Sign out button is visible at 320px');
    // The three mode tabs sit in a box that clips, so check each label fits inside its own tab.
    const tabs = await p.evaluate(() => [...document.querySelectorAll('.seg button')].map((b) => ({ text: b.textContent.trim(), fits: b.scrollWidth <= b.clientWidth + 1, h: b.getBoundingClientRect().height })));
    assert.equal(tabs.length, 3);
    for (const t of tabs) {
      assert.ok(t.fits, `mode tab "${t.text}" is cut off at 320px`);
      assert.ok(t.h >= 44, `mode tab "${t.text}" is shorter than 44px (${t.h})`);
    }
  } finally {
    await ctx.close();
  }
});

/* ---------- tests with their own browser context (the shared page stays untouched) ---------- */
const reportIf = (errs) => assert.deepEqual(errs, [], 'console / page errors on this page');

// A fresh context + page with the same setup as the shared page, plus small helpers bound to that page.
async function fresh({ viewport = { width: 1280, height: 800 }, extra = {}, setup } = {}) {
  const ctx = await browser.newContext({ viewport, reducedMotion: 'reduce', ...extra });
  const p = await ctx.newPage();
  const errs = [];
  p.on('console', (m) => { if (m.type() === 'error') errs.push(`console: ${m.text()}`); });
  p.on('pageerror', (e) => errs.push(`pageerror: ${e.message}`));
  const dialogs = [];
  p.on('dialog', (d) => { dialogs.push(d.message()); d.accept(); });
  await p.route(/^https?:\/\/(?!127\.0\.0\.1)/, (r) => r.fulfill({ status: 200, contentType: 'text/css', body: '' }));
  if (setup) await setup(p);
  const h = {
    ctx, p, errs, dialogs,
    tile: (name) => p.locator('#grid .photo').filter({ has: p.locator('.fname', { hasText: new RegExp(`^${reEsc(name)}$`) }) }),
    idOf: (name) => p.evaluate((nm) => {
      for (const n of window.__sorter.state.be.nodes.values()) if (!n.folder && n.name === nm) return n.id;
      return null;
    }, name),
    folderId: (name) => p.evaluate((nm) => {
      for (const n of window.__sorter.state.be.nodes.values()) if (n.folder && n.name === nm) return n.id;
      return null;
    }, name),
    kitchenId: () => p.evaluate((jach) => {
      const nodes = window.__sorter.state.be.nodes;
      for (const n of nodes.values()) {
        if (!n.folder || n.name !== 'Kitchen') continue;
        const chain = [];
        let c = nodes.get(n.parent);
        while (c) { chain.push(c.name); c = nodes.get(c.parent); }
        if (chain[0] === 'Interior' && chain[1] === 'Main House' && chain[2] === jach) return n.id;
      }
      return null;
    }, JACH),
    where: (id) => p.evaluate((nid) => {
      const nodes = window.__sorter.state.be.nodes;
      const n = nodes.get(nid);
      if (!n) return null;
      const dir = [];
      let c = nodes.get(n.parent);
      while (c) { dir.unshift(c.name); c = nodes.get(c.parent); }
      return { name: n.name, dir: dir.join(' > ') };
    }, id),
    open: async (url = `${origin}/index.html?demo=1`) => {
      await p.goto(url);
      await p.locator('#grid .pickgrid').waitFor();
    },
    patrick: async () => {
      await p.locator('#grid .pickgrid button', { hasText: 'Patrick (Photos to Sort)' }).click();
      await p.locator('#grid .photo').first().waitFor();
    },
    label: async (names) => {
      for (const n of names) await h.tile(n).click();
      await p.waitForFunction((k) => document.querySelector('#count').textContent.startsWith(`${k} photo`), names.length);
      await p.click('[data-mode="finished"]');
      await p.selectOption('#clientSel', { label: JACH });
      await p.click('[data-type="Main House"]');
      await p.click('[data-folder="Kitchen"]');
      await p.locator('#stagedBar').waitFor({ state: 'visible' });
    },
    review: async () => {
      await p.click('#reviewBtn');
      await p.locator('#rvApply').waitFor({ state: 'visible' });
    },
    apply: async () => {
      await p.click('#rvApply');
      await p.waitForFunction(() => /^Done\./.test(document.querySelector('#rvProgress').textContent));
    },
    labelKeys: () => p.evaluate(() => Object.keys(sessionStorage).filter((k) => k.startsWith('sdh-sorter-labels') && sessionStorage.getItem(k))),
  };
  return h;
}
const KITCHEN = `${SORTED} > ${JACH} > Main House > Interior > Kitchen`;

test('Back/Forward and the address follow the folder, reload stays in the folder, unknown id opens the start', { timeout: 60000 }, async () => {
  const h = await fresh();
  const p = h.p;
  try {
    await h.open();
    await h.patrick();
    const patrickId = await h.folderId('Patrick (Photos to Sort)');
    assert.ok(patrickId);
    assert.equal(new URL(p.url()).hash, `#f=${patrickId}`);
    await p.goBack();
    await p.locator('#grid .pickgrid').waitFor();
    assert.equal((await p.locator('#crumbs button[aria-current="page"]').innerText()).trim(), 'Pictures To Sort');
    await p.goForward();
    await p.locator('#grid .photo').first().waitFor();
    assert.equal(await p.locator('#grid .photo').count(), 19);
    await p.reload();
    await p.locator('#grid .photo').first().waitFor();
    assert.equal(await p.locator('#grid .photo').count(), 19);
    assert.equal((await p.locator('#crumbs button[aria-current="page"]').innerText()).trim(), 'Patrick (Photos to Sort)');
    await p.goto(`${origin}/index.html?demo=1#f=nope`);
    await p.locator('#grid .pickgrid').waitFor();
    assert.equal((await p.locator('#crumbs button[aria-current="page"]').innerText()).trim(), 'Pictures To Sort');
    assert.equal(await p.locator('#signinError').isHidden(), true);
    reportIf(h.errs);
  } finally {
    await h.ctx.close();
  }
});

test('labels survive a reload, then Move names the photos and clears the saved labels', { timeout: 60000 }, async () => {
  const h = await fresh();
  const p = h.p;
  try {
    await h.open();
    await h.patrick();
    await h.label(['IMG_4001.jpg', 'IMG_4002.jpg']);
    assert.match(await p.locator('#stagedText').innerText(), /^2 photos labeled but NOT moved yet/);
    await p.reload();
    await p.locator('#grid .photo').first().waitFor();
    await p.locator('#stagedBar').waitFor({ state: 'visible' });
    assert.match(await p.locator('#stagedText').innerText(), /^2 photos labeled/);
    for (const n of ['IMG_4001.jpg', 'IMG_4002.jpg']) {
      const tag = h.tile(n).locator('.tag');
      assert.equal(await tag.isVisible(), true);
      assert.equal((await tag.innerText()).trim(), 'Kitchen');
    }
    assert.match(await p.locator('#status').textContent(), /still labeled from before/);
    const ids2 = await Promise.all(['IMG_4001.jpg', 'IMG_4002.jpg'].map(h.idOf));
    await h.review();
    await h.apply();
    assert.deepEqual(await h.where(ids2[0]), { name: 'Jachowicz_MainHouse_Kitchen_03.jpg', dir: KITCHEN });
    assert.deepEqual(await h.where(ids2[1]), { name: 'Jachowicz_MainHouse_Kitchen_04.jpg', dir: KITCHEN });
    assert.deepEqual(await h.labelKeys(), [], 'no saved labels remain after the move');
    reportIf(h.errs);
  } finally {
    await h.ctx.close();
  }
});

test('numbers are rechecked at move time when a coworker adds a file meanwhile', { timeout: 60000 }, async () => {
  const h = await fresh();
  const p = h.p;
  try {
    await h.open();
    await h.patrick();
    const ids = await Promise.all(['IMG_4003.jpg', 'IMG_4004.jpg'].map(h.idOf));
    await h.label(['IMG_4003.jpg', 'IMG_4004.jpg']);
    await h.review();
    const list = await p.locator('#rvList').innerText();
    assert.match(list, /Jachowicz_MainHouse_Kitchen_03\.jpg/);
    assert.match(list, /Jachowicz_MainHouse_Kitchen_04\.jpg/);
    const kitchenId = await h.kitchenId();
    assert.ok(kitchenId, 'found the Kitchen folder');
    await p.evaluate((kid) => {
      window.__sorter.state.be.nodes.set('coworker1', { id: 'coworker1', name: 'Jachowicz_MainHouse_Kitchen_03.jpg', parent: kid, mimeType: 'image/jpeg' });
    }, kitchenId);
    await h.apply();
    assert.deepEqual(await h.where(ids[0]), { name: 'Jachowicz_MainHouse_Kitchen_04.jpg', dir: KITCHEN });
    assert.deepEqual(await h.where(ids[1]), { name: 'Jachowicz_MainHouse_Kitchen_05.jpg', dir: KITCHEN });
    assert.deepEqual(await h.where('coworker1'), { name: 'Jachowicz_MainHouse_Kitchen_03.jpg', dir: KITCHEN });
    assert.match(await p.locator('#rvProgress').innerText(), /got the next free number/);
    reportIf(h.errs);
  } finally {
    await h.ctx.close();
  }
});

test('a photo someone else already moved is skipped', { timeout: 60000 }, async () => {
  const h = await fresh();
  const p = h.p;
  try {
    await h.open();
    await h.patrick();
    const [id5, id6] = await Promise.all(['IMG_4005.jpg', 'IMG_4006.jpg'].map(h.idOf));
    await h.label(['IMG_4005.jpg', 'IMG_4006.jpg']);
    const unfinishedId = await h.folderId('Unfinished Projects');
    assert.ok(unfinishedId);
    await p.evaluate(([id, to]) => { window.__sorter.state.be.nodes.get(id).parent = to; }, [id5, unfinishedId]);
    await p.click('#reviewBtn');
    await p.waitForFunction(() => {
      const a = document.querySelector('#rvApply');
      return (a && !a.hidden && a.offsetParent !== null) || document.querySelector('#rvSummary')?.textContent.trim();
    });
    const prog = await p.locator('#rvProgress').innerText();
    assert.match(prog, /no longer in/);
    assert.match(prog, /IMG_4005\.jpg/);
    const list = await p.locator('#rvList').innerText();
    assert.match(list, /IMG_4006\.jpg/);
    assert.match(list, /Jachowicz_MainHouse_Kitchen_03\.jpg/);
    assert.doesNotMatch(list, /IMG_4005\.jpg/);
    assert.match(await p.locator('#rvApply').innerText(), /Move 1 photo\b(?!s)/);
    await h.apply();
    assert.deepEqual(await h.where(id6), { name: 'Jachowicz_MainHouse_Kitchen_03.jpg', dir: KITCHEN });
    assert.deepEqual(await h.where(id5), { name: 'IMG_4005.jpg', dir: `${BASE} > Unfinished Projects` });
    await p.click('#rvCancel');
    await p.locator('#stagedBar').waitFor({ state: 'hidden' });
    reportIf(h.errs);
  } finally {
    await h.ctx.close();
  }
});

test('a broken thumbnail falls back to a file-type tile', { timeout: 60000 }, async () => {
  const h = await fresh();
  const p = h.p;
  try {
    let thumbReqs = 0;
    p.on('request', (r) => { if (r.url().endsWith('/no-such-thumb.png')) thumbReqs += 1; });
    await h.open();
    // A reload builds a fresh fake Drive, so set the bad thumbnail, then open Patrick without reloading.
    const id = await h.idOf('IMG_4010.jpg');
    await p.evaluate((i) => { window.__sorter.state.be.nodes.get(i).thumb = '/no-such-thumb.png'; }, id);
    await h.patrick();
    await p.waitForFunction(() => {
      const t = [...document.querySelectorAll('#grid .photo')].find((el) => el.querySelector('.fname')?.textContent === 'IMG_4010.jpg');
      return t && !t.querySelector('img') && t.querySelector('.nothumb')?.textContent.trim() === 'JPG';
    });
    assert.equal(await h.tile('IMG_4010.jpg').locator('img').count(), 0);
    assert.equal((await h.tile('IMG_4010.jpg').locator('.nothumb').innerText()).trim(), 'JPG');
    assert.equal(await h.tile('IMG_4001.jpg').locator('img').count(), 1, 'other tiles keep their picture');
    assert.match(await p.locator('#folderCount').innerText(), /1 preview could not load/);
    // the count belongs to that folder only: the folder picker (no photos) must not repeat it
    await p.locator('#crumbs button', { hasText: 'Pictures To Sort' }).click();
    await p.locator('#grid .pickgrid').waitFor();
    assert.doesNotMatch(await p.locator('#folderCount').innerText(), /preview/);
    await p.waitForTimeout(3000); // a third try would have shown up by now
    assert.equal(thumbReqs, 2, 'one try plus exactly one retry');
    reportIf(h.errs.filter((e) => !/^console: Failed to load resource/.test(e)));
  } finally {
    await h.ctx.close();
  }
});

test('sign out drops the labels and a new sign-in starts clean', { timeout: 60000 }, async () => {
  const h = await fresh();
  const p = h.p;
  try {
    await h.open();
    await h.patrick();
    await h.label(['IMG_4001.jpg']);
    assert.equal((await h.labelKeys()).length, 1);
    await p.click('#signoutBtn');
    await p.locator('#signin').waitFor({ state: 'visible' });
    assert.equal(await p.locator('#app').isHidden(), true);
    assert.deepEqual(await h.labelKeys(), []);
    await p.click('#signinBtn');
    await p.locator('#app').waitFor({ state: 'visible' });
    await p.locator('#grid .pickgrid, #grid .photo').first().waitFor();
    assert.equal(await p.locator('#stagedBar').isHidden(), true);
    const visibleTags = await p.evaluate(() => [...document.querySelectorAll('#grid .tag')].filter((t) => t.getBoundingClientRect().width > 0).length);
    assert.equal(visibleTags, 0);
    reportIf(h.errs);
  } finally {
    await h.ctx.close();
  }
});

test('sign-in error says in plain words that the account cannot open the folders', { timeout: 60000 }, async () => {
  const mockSrc = fs.readFileSync(path.join(ROOT, 'mock.js'), 'utf8');
  const needle = 'async listFolder(id) {';
  assert.ok(mockSrc.includes(needle));
  const patched = mockSrc.replace(needle, "async listFolder(id) { if (id === config.SORTED_FOLDER_ID) { const e = new Error('Google Drive said: File not found: x.'); e.status = 404; throw e; }");
  const h = await fresh({
    setup: (p) => p.route(/\/mock\.js$/, (r) => r.fulfill({ status: 200, contentType: 'text/javascript; charset=utf-8', body: patched })),
  });
  const p = h.p;
  try {
    await p.goto(`${origin}/index.html?demo=1`);
    await p.locator('#signinError').waitFor({ state: 'visible' });
    const text = await p.locator('#signinError').innerText();
    assert.match(text, /cannot open the SDH Project Photos folders/);
    assert.match(text, /demo@spacesdh\.example/);
    assert.equal(await p.locator('#app').isHidden(), true);
  } finally {
    await h.ctx.close();
  }
});

test('Open in Drive link is big enough to tap (28px on desktop, 44px on a phone)', { timeout: 60000 }, async () => {
  const heightOf = (p) => p.evaluate(() => document.querySelector('#grid a.open').getBoundingClientRect().height);
  const d = await fresh();
  try {
    await d.open();
    await d.patrick();
    await d.p.locator('#grid a.open').first().waitFor();
    const hd = await heightOf(d.p);
    assert.ok(hd >= 28, `desktop link is ${hd}px tall`);
    reportIf(d.errs);
  } finally {
    await d.ctx.close();
  }
  const m = await fresh({ viewport: { width: 375, height: 812 }, extra: { hasTouch: true, isMobile: true } });
  try {
    await m.open();
    await m.patrick();
    await m.p.locator('#grid a.open').first().waitFor();
    const hm = await heightOf(m.p);
    assert.ok(hm >= 44, `phone link is ${hm}px tall`);
    reportIf(m.errs);
  } finally {
    await m.ctx.close();
  }
});

// ---- round 2 ----
const wrapBe = (p, kind, arg) => p.evaluate(([k, a]) => {
  const be = window.__sorter.state.be;
  be.__orig = be.__orig || {};
  if (!be.__orig[k]) be.__orig[k] = be[k].bind(be);
  const o = be.__orig[k];
  if (k === 'listFolder') {
    be.listFolder = async (id) => {
      if (id === a.id) { const e = new Error(a.message || 'gone'); if (a.status) e.status = a.status; throw e; }
      return o(id);
    };
  } else if (k === 'folderInfo') {
    be.folderInfo = async (id) => {
      if (id === a.id) { const e = new Error(a.message || 'File not found'); if (a.status) e.status = a.status; throw e; }
      return o(id);
    };
  } else if (a.delay) {
    be.moveFile = async (...x) => { await new Promise((r) => setTimeout(r, a.delay)); return o(...x); };
  } else {
    be.moveFile = async (...x) => {
      if (x[0] !== a.id) return o(...x);
      if (a.status) throw Object.assign(new Error(a.message || 'File not found'), { status: a.status });
      if (a.move) await o(...x);
      const e = new Error('The connection dropped.'); e.uncertain = true; throw e;
    };
  }
}, [kind, arg]);
const unwrapBe = (p, k) => p.evaluate((kk) => { const be = window.__sorter.state.be; if (be.__orig?.[kk]) be[kk] = be.__orig[kk]; }, k);

test('B) a labeled photo whose source folder is gone does not block the others', { timeout: 60000 }, async () => {
  const h = await fresh();
  const p = h.p;
  try {
    await h.open();
    await h.patrick();
    const id1 = await h.idOf('IMG_4001.jpg');
    await h.label(['IMG_4001.jpg']);
    await p.locator('#crumbs button', { hasText: 'Pictures To Sort' }).click();
    await p.locator('#grid .pickgrid button', { hasText: 'Pool house - Print Photos' }).click();
    await p.locator('#grid .photo').first().waitFor();
    const pid = await h.idOf('PRINT_7001.jpg');
    await h.label(['PRINT_7001.jpg']);
    const poolId = await h.folderId('Pool house - Print Photos');
    await wrapBe(p, 'listFolder', { id: poolId, status: 404 });
    await h.review();
    const prog = await p.locator('#rvProgress').innerText();
    assert.match(prog, /no longer in/);
    assert.match(prog, /PRINT_7001\.jpg/);
    assert.match(await p.locator('#rvApply').innerText(), /^Move 1 photo$/);
    await h.apply();
    assert.deepEqual(await h.where(id1), { name: 'Jachowicz_MainHouse_Kitchen_03.jpg', dir: KITCHEN });
    assert.equal((await h.where(pid)).name, 'PRINT_7001.jpg');
    reportIf(h.errs);
  } finally {
    await h.ctx.close();
  }
});

test('C) a failed recheck moves nothing, keeps the labels, and a retry works', { timeout: 60000 }, async () => {
  const h = await fresh();
  const p = h.p;
  try {
    await h.open();
    await h.patrick();
    const ids = await Promise.all(['IMG_4001.jpg', 'IMG_4002.jpg'].map(h.idOf));
    await h.label(['IMG_4001.jpg', 'IMG_4002.jpg']);
    await h.review();
    const logBefore = await p.evaluate(() => localStorage.getItem('sdh-sorter-log'));
    await wrapBe(p, 'listFolder', { id: await h.kitchenId(), message: 'Google Drive did not answer.' });
    await p.click('#rvApply');
    await p.waitForFunction(() => /No photos were moved/.test(document.querySelector('#rvProgress').textContent));
    assert.match(await p.locator('#rvProgress').innerText(), /did not answer/);
    for (let i = 0; i < 2; i += 1) assert.equal((await h.where(ids[i])).dir, PATRICK);
    assert.match((await h.where(ids[0])).name, /^IMG_/);
    assert.equal(await p.locator('#stagedBar').isVisible(), true);
    assert.equal(await p.evaluate(() => localStorage.getItem('sdh-sorter-log')), logBefore);
    await unwrapBe(p, 'listFolder');
    await p.click('#rvCancel');
    await p.locator('#review').waitFor({ state: 'hidden' });
    await h.review();
    await h.apply();
    assert.deepEqual(await h.where(ids[0]), { name: 'Jachowicz_MainHouse_Kitchen_03.jpg', dir: KITCHEN });
    assert.deepEqual(await h.where(ids[1]), { name: 'Jachowicz_MainHouse_Kitchen_04.jpg', dir: KITCHEN });
    reportIf(h.errs);
  } finally {
    await h.ctx.close();
  }
});

async function coworkerAddsKitchen03(h) {
  const kid = await h.kitchenId();
  await h.p.evaluate((k) => {
    window.__sorter.state.be.nodes.set('coworker1', { id: 'coworker1', name: 'Jachowicz_MainHouse_Kitchen_03.jpg', parent: k, mimeType: 'image/jpeg' });
  }, kid);
}

test('D) Undo after a renumbered batch puts the photos back and leaves the coworker file', { timeout: 60000 }, async () => {
  const h = await fresh();
  const p = h.p;
  try {
    await h.open();
    await h.patrick();
    const ids = await Promise.all(['IMG_4003.jpg', 'IMG_4004.jpg'].map(h.idOf));
    await h.label(['IMG_4003.jpg', 'IMG_4004.jpg']);
    await h.review();
    await coworkerAddsKitchen03(h);
    await h.apply();
    assert.equal((await h.where(ids[0])).name, 'Jachowicz_MainHouse_Kitchen_04.jpg');
    await p.click('#rvCancel');
    await p.click('#undoBtn');
    await p.waitForFunction(() => document.querySelector('#status').textContent.startsWith('Undo finished'));
    assert.deepEqual(await h.where(ids[0]), { name: 'IMG_4003.jpg', dir: PATRICK });
    assert.deepEqual(await h.where(ids[1]), { name: 'IMG_4004.jpg', dir: PATRICK });
    assert.deepEqual(await h.where('coworker1'), { name: 'Jachowicz_MainHouse_Kitchen_03.jpg', dir: KITCHEN });
    reportIf(h.errs);
  } finally {
    await h.ctx.close();
  }
});

test('E) a mixed batch (finished + construction) renumbers only the finished photos', { timeout: 60000 }, async () => {
  const h = await fresh();
  const p = h.p;
  try {
    await h.open();
    await h.patrick();
    const ids = await Promise.all(['IMG_4001.jpg', 'IMG_4002.jpg', 'IMG_4003.jpg'].map(h.idOf));
    await h.label(['IMG_4001.jpg', 'IMG_4002.jpg']);
    await h.tile('IMG_4003.jpg').click();
    await p.waitForFunction(() => document.querySelector('#count').textContent.startsWith('1 photo'));
    await p.click('[data-mode="construction"]');
    await p.selectOption('#conSel', { label: 'CONLEY PROJECT' });
    await p.click('#conGo');
    await h.review();
    await coworkerAddsKitchen03(h);
    await h.apply();
    assert.deepEqual(await h.where(ids[2]), { name: 'IMG_4003.jpg', dir: `${BASE} > Unfinished Projects > CONLEY PROJECT` });
    assert.deepEqual(await h.where(ids[0]), { name: 'Jachowicz_MainHouse_Kitchen_04.jpg', dir: KITCHEN });
    assert.deepEqual(await h.where(ids[1]), { name: 'Jachowicz_MainHouse_Kitchen_05.jpg', dir: KITCHEN });
    await p.click('#rvCancel');
    assert.equal(await p.locator('#undoBtn').innerText(), 'Undo last batch (3)');
    reportIf(h.errs);
  } finally {
    await h.ctx.close();
  }
});

for (const moved of [true, false]) {
  test(`F) a lost answer (${moved ? 'the move did happen' : 'the move did not happen'}), then Undo`, { timeout: 60000 }, async () => {
    const h = await fresh();
    const p = h.p;
    try {
      await h.open();
      await h.patrick();
      const ids = await Promise.all(['IMG_4001.jpg', 'IMG_4002.jpg'].map(h.idOf));
      await h.label(['IMG_4001.jpg', 'IMG_4002.jpg']);
      await h.review();
      await wrapBe(p, 'moveFile', { id: ids[0], move: moved });
      await p.click('#rvApply');
      await p.waitForFunction(() => /moved\./.test(document.querySelector('#rvProgress').textContent) && !/Moving/.test(document.querySelector('#rvProgress').textContent));
      const prog = await p.locator('#rvProgress').innerText();
      assert.match(prog, /1 moved/);
      assert.match(prog, /may have moved after all/);
      await unwrapBe(p, 'moveFile');
      await p.click('#rvCancel');
      await p.locator('#review').waitFor({ state: 'hidden' });
      assert.equal(await p.locator('#undoBtn').innerText(), 'Undo last batch (2)', 'the uncertain move is logged for Undo');
      await p.click('#undoBtn');
      await p.waitForFunction(() => /^Undo/.test(document.querySelector('#status').textContent) && !/Undoing/.test(document.querySelector('#status').textContent));
      assert.doesNotMatch(await p.locator('#status').textContent(), /could not be moved back/);
      // Undo only counts photos it really moved back
      if (moved) assert.match(await p.locator('#status').textContent(), /Undo finished\. 2 photos are back\.$/);
      else assert.match(await p.locator('#status').textContent(), /Undo finished\. 1 photo is back\. 1 was not where this batch would have put it/);
      assert.deepEqual(await h.where(ids[0]), { name: 'IMG_4001.jpg', dir: PATRICK });
      assert.deepEqual(await h.where(ids[1]), { name: 'IMG_4002.jpg', dir: PATRICK });
      reportIf(h.errs);
    } finally {
      await h.ctx.close();
    }
  });
}

test('G) a link to an unknown folder opens the start folder with a visible notice', { timeout: 60000 }, async () => {
  const h = await fresh();
  const p = h.p;
  try {
    await h.open(`${origin}/index.html?demo=1#f=nope`);
    await p.locator('#notice').waitFor({ state: 'visible' });
    assert.match(await p.locator('#notice').innerText(), /could not be opened/);
    await h.patrick();
    assert.equal(await p.locator('#notice').isHidden(), true);
    reportIf(h.errs);
  } finally {
    await h.ctx.close();
  }
});

test('H) Sign out is off while a move runs', { timeout: 60000 }, async () => {
  const h = await fresh();
  const p = h.p;
  try {
    await h.open();
    await h.patrick();
    await h.label(['IMG_4001.jpg']);
    await h.review();
    await wrapBe(p, 'moveFile', { delay: 800 });
    await p.click('#rvApply');
    await p.waitForFunction(() => /Moving/.test(document.querySelector('#rvProgress').textContent));
    assert.equal(await p.locator('#signoutBtn').isDisabled(), true);
    await p.waitForFunction(() => /^Done\./.test(document.querySelector('#rvProgress').textContent));
    await p.waitForFunction(() => !document.querySelector('#signoutBtn').disabled);
    assert.equal(await p.locator('#signoutBtn').isEnabled(), true);
    reportIf(h.errs);
  } finally {
    await h.ctx.close();
  }
});

/* ---------- round 3: preview, construction name clash, labels per account, sign out while loading ---------- */
const zoomOf = (h, name) => h.tile(name).locator('xpath=..').locator('.zoom');
const countText = (p) => p.locator('#count').innerText();

test('P-a) the magnifier opens the preview without selecting the tile', { timeout: 60000 }, async () => {
  const h = await fresh();
  const p = h.p;
  try {
    await h.open();
    await h.patrick();
    await zoomOf(h, 'IMG_4001.jpg').click();
    await p.locator('#preview').waitFor({ state: 'visible' });
    assert.equal(await p.locator('#preview').evaluate((d) => d.open), true);
    assert.equal(await p.locator('#pvName').innerText(), 'IMG_4001.jpg');
    assert.equal(await p.locator('#pvPos').innerText(), '1 of 19');
    assert.equal(await p.locator('#pvPrev').isDisabled(), true);
    assert.equal(await p.locator('#pvNext').isDisabled(), false);
    assert.ok(await p.locator('#pvImg').getAttribute('src'), 'preview image has a src');
    await p.waitForFunction(() => { const i = document.querySelector('#pvImg'); return i.complete && i.naturalWidth > 0; });
    assert.equal(await countText(p), 'Select photos to label them');
    assert.equal(await h.tile('IMG_4001.jpg').evaluate((el) => el.classList.contains('sel')), false);
    reportIf(h.errs);
  } finally {
    await h.ctx.close();
  }
});

test('P-b) arrows step, Select works, Escape closes but keeps the selection', { timeout: 60000 }, async () => {
  const h = await fresh();
  const p = h.p;
  try {
    await h.open();
    await h.patrick();
    await zoomOf(h, 'IMG_4001.jpg').click();
    await p.locator('#preview').waitFor({ state: 'visible' });
    await p.keyboard.press('ArrowRight');
    await p.waitForFunction(() => document.querySelector('#pvName').textContent === 'IMG_4002.jpg');
    assert.equal(await p.locator('#pvPos').innerText(), '2 of 19');
    await p.click('#pvSelect');
    assert.equal((await p.locator('#pvSelect').innerText()).trim(), 'Select', 'the label stays put; aria-pressed carries the state');
    assert.equal(await p.locator('#pvSelect').getAttribute('aria-pressed'), 'true');
    assert.equal(await countText(p), '1 photo selected');
    assert.equal(await h.tile('IMG_4002.jpg').evaluate((el) => el.classList.contains('sel')), true);
    await p.keyboard.press('ArrowRight');
    await p.waitForFunction(() => document.querySelector('#pvName').textContent === 'IMG_4003.jpg');
    await p.click('#pvSelect');
    assert.equal(await countText(p), '2 photos selected');
    await p.keyboard.press('ArrowLeft');
    await p.waitForFunction(() => document.querySelector('#pvName').textContent === 'IMG_4002.jpg');
    await p.keyboard.press('Escape');
    await p.locator('#preview').waitFor({ state: 'hidden' });
    assert.equal(await countText(p), '2 photos selected', 'Escape in the preview keeps the selection');
    reportIf(h.errs);
  } finally {
    await h.ctx.close();
  }
});

test('P-c) a labeled photo shows its label in the preview', { timeout: 60000 }, async () => {
  const h = await fresh();
  const p = h.p;
  try {
    await h.open();
    await h.patrick();
    await h.label(['IMG_4001.jpg']);
    await zoomOf(h, 'IMG_4001.jpg').click();
    await p.locator('#preview').waitFor({ state: 'visible' });
    await p.locator('#pvTag').waitFor({ state: 'visible' });
    assert.equal((await p.locator('#pvTag').innerText()).trim(), 'Kitchen');
    reportIf(h.errs);
  } finally {
    await h.ctx.close();
  }
});

test('P-d) the video preview shows the video note, no Next, and an Open in Drive link', { timeout: 60000 }, async () => {
  const h = await fresh();
  const p = h.p;
  try {
    await h.open();
    await h.patrick();
    await zoomOf(h, 'DJI_0231.MP4').click();
    await p.locator('#preview').waitFor({ state: 'visible' });
    await p.locator('#pvNote').waitFor({ state: 'visible' });
    assert.match(await p.locator('#pvNote').innerText(), /video/i);
    assert.equal(await p.locator('#pvNext').isDisabled(), true);
    assert.equal(await p.locator('#pvOpen').isVisible(), true);
    assert.ok(await p.locator('#pvOpen').getAttribute('href'), 'Open in Drive has an href');
    reportIf(h.errs);
  } finally {
    await h.ctx.close();
  }
});

test('P-e) a big preview that will not load says so instead of a broken image', { timeout: 60000 }, async () => {
  const h = await fresh();
  const p = h.p;
  try {
    await h.open();
    const id = await h.idOf('IMG_4005.jpg');
    await p.evaluate((i) => { window.__sorter.state.be.nodes.get(i).thumb = '/no-such-big.png'; }, id);
    await h.patrick();
    await zoomOf(h, 'IMG_4005.jpg').click();
    await p.locator('#preview').waitFor({ state: 'visible' });
    await p.locator('#pvNone').waitFor({ state: 'visible' });
    assert.equal(await p.locator('#pvImg').isHidden(), true);
    // (no console-error check here: a 404 image logs one)
  } finally {
    await h.ctx.close();
  }
});

test('P-f) the Back button closes the preview and shows the folder picker', { timeout: 60000 }, async () => {
  const h = await fresh();
  const p = h.p;
  try {
    await h.open();
    await h.patrick();
    await zoomOf(h, 'IMG_4001.jpg').click();
    await p.locator('#preview').waitFor({ state: 'visible' });
    await p.goBack();
    await p.locator('#preview').waitFor({ state: 'hidden' });
    await p.locator('#grid .pickgrid').waitFor();
    assert.equal(await p.locator('#preview').evaluate((d) => d.open), false);
    reportIf(h.errs);
  } finally {
    await h.ctx.close();
  }
});

test('P-g) the magnifier is big enough, clear of the video link, and fits at 320px', { timeout: 90000 }, async () => {
  const d = await fresh();
  try {
    await d.open();
    await d.patrick();
    await d.p.locator('#grid a.open').first().waitFor();
    const r = await d.p.evaluate(() => {
      const a = document.querySelector('#grid a.open');
      const z = a.closest('.tile').querySelector('.zoom');
      const za = z.getBoundingClientRect();
      const aa = a.getBoundingClientRect();
      const overlap = za.left < aa.right && aa.left < za.right && za.top < aa.bottom && aa.top < za.bottom;
      return { w: za.width, h: za.height, overlap };
    });
    assert.ok(r.w >= 28 && r.h >= 28, `desktop magnifier is ${r.w}x${r.h}`);
    assert.equal(r.overlap, false, 'magnifier overlaps the Open in Drive link');
    reportIf(d.errs);
  } finally {
    await d.ctx.close();
  }
  const m = await fresh({ viewport: { width: 375, height: 812 }, extra: { hasTouch: true, isMobile: true } });
  try {
    await m.open();
    await m.patrick();
    await m.p.locator('#grid .zoom').first().waitFor();
    const s = await m.p.evaluate(() => { const r = document.querySelector('#grid .zoom').getBoundingClientRect(); return { w: r.width, h: r.height }; });
    assert.ok(s.w >= 44 && s.h >= 44, `phone magnifier is ${s.w}x${s.h}`);
    reportIf(m.errs);
  } finally {
    await m.ctx.close();
  }
  const t = await fresh({ viewport: { width: 320, height: 568 } });
  try {
    await t.open();
    await t.patrick();
    await t.p.locator('#grid .zoom').first().waitFor();
    const fit = () => t.p.evaluate(() => ({ sw: document.documentElement.scrollWidth, iw: window.innerWidth }));
    let f = await fit();
    assert.ok(f.sw <= f.iw, `sideways scroll at 320px: ${f.sw} > ${f.iw}`);
    await t.p.locator('#grid .zoom').first().click();
    await t.p.locator('#preview').waitFor({ state: 'visible' });
    const dlg = await t.p.evaluate(() => ({ right: document.querySelector('#preview').getBoundingClientRect().right, iw: window.innerWidth }));
    assert.ok(dlg.right <= dlg.iw, `preview dialog overflows at 320px: right ${dlg.right} > ${dlg.iw}`);
    assert.equal(await t.p.locator('#pvSelect').isVisible(), true);
    f = await fit();
    assert.ok(f.sw <= f.iw, `sideways scroll with the preview open: ${f.sw} > ${f.iw}`);
    reportIf(t.errs);
  } finally {
    await t.ctx.close();
  }
});

test('N) construction photo with a name already in the project folder: note shown, both files end up there', { timeout: 90000 }, async () => {
  const conLabel = async (h, n) => {
    await h.tile(n).click();
    await h.p.waitForFunction(() => document.querySelector('#count').textContent.startsWith('1 photo'));
    await h.p.click('[data-mode="construction"]');
    await h.p.selectOption('#conSel', { label: 'CONLEY PROJECT' });
    await h.p.click('#conGo');
    await h.p.locator('#stagedBar').waitFor({ state: 'visible' });
  };
  const conleyId = (p) => p.evaluate(() => {
    const nodes = window.__sorter.state.be.nodes;
    for (const n of nodes.values()) if (n.folder && n.name === 'CONLEY PROJECT' && nodes.get(n.parent)?.name === 'Unfinished Projects') return n.id;
    return null;
  });
  const CON = `${BASE} > Unfinished Projects > CONLEY PROJECT`;
  // case 1: the project folder already has an IMG_4001.jpg
  const h = await fresh();
  const p = h.p;
  try {
    await h.open();
    await h.patrick();
    const id = await h.idOf('IMG_4001.jpg');
    await conLabel(h, 'IMG_4001.jpg');
    const cid = await conleyId(p);
    assert.ok(cid, 'found CONLEY PROJECT');
    await p.evaluate((c) => { window.__sorter.state.be.nodes.set('clash1', { id: 'clash1', name: 'IMG_4001.jpg', parent: c, mimeType: 'image/jpeg' }); }, cid);
    await h.review();
    const prog = await p.locator('#rvProgress').innerText();
    assert.match(prog, /same name/);
    assert.match(prog, /CONLEY PROJECT/);
    assert.match(prog, /IMG_4001\.jpg/);
    await h.apply();
    assert.deepEqual(await h.where(id), { name: 'IMG_4001.jpg', dir: CON });
    assert.deepEqual(await h.where('clash1'), { name: 'IMG_4001.jpg', dir: CON });
    const n = await p.evaluate((c) => [...window.__sorter.state.be.nodes.values()].filter((x) => !x.folder && x.name === 'IMG_4001.jpg' && x.parent === c).length, cid);
    assert.equal(n, 2);
    reportIf(h.errs);
  } finally {
    await h.ctx.close();
  }
  // case 2: two photos with the same name in one batch
  const g = await fresh();
  const q = g.p;
  try {
    await g.open();
    const id2 = await g.idOf('IMG_4002.jpg');
    await q.evaluate((i) => { window.__sorter.state.be.nodes.get(i).name = 'IMG_4003.jpg'; }, id2);
    await g.patrick();
    const twins = q.locator('#grid .photo').filter({ has: q.locator('.fname', { hasText: /^IMG_4003\.jpg$/ }) });
    assert.equal(await twins.count(), 2);
    await twins.nth(0).click();
    await twins.nth(1).click();
    await q.waitForFunction(() => document.querySelector('#count').textContent.startsWith('2 photos'));
    await q.click('[data-mode="construction"]');
    await q.selectOption('#conSel', { label: 'CONLEY PROJECT' });
    await q.click('#conGo');
    await q.locator('#stagedBar').waitFor({ state: 'visible' });
    await g.review();
    assert.match(await q.locator('#rvProgress').innerText(), /IMG_4003\.jpg/);
    reportIf(g.errs);
  } finally {
    await g.ctx.close();
  }
});

test('L) saved labels belong to one account; bad saved data does not break sign-in', { timeout: 120000 }, async () => {
  const OTHER = 'sdh-sorter-labels:other@x.com';
  const DEMO = 'sdh-sorter-labels:demo@spacesdh.example';
  const h = await fresh();
  const p = h.p;
  try {
    await h.open();
    await h.patrick();
    const fid = await h.idOf('IMG_4001.jpg');
    const parent = await p.evaluate((i) => window.__sorter.state.be.nodes.get(i).parent, fid);
    const otherVal = JSON.stringify([{ file: { id: fid, name: 'IMG_4001.jpg', parent, mimeType: 'image/jpeg' }, a: { kind: 'unknown' } }]);
    await p.evaluate(([k, v]) => sessionStorage.setItem(k, v), [OTHER, otherVal]);
    await p.reload();
    await p.locator('#grid .pickgrid, #grid .photo').first().waitFor();
    assert.doesNotMatch(await p.locator('#status').textContent(), /still labeled/);
    assert.equal(await p.locator('#stagedBar').isHidden(), true);
    assert.equal(await p.locator('#grid .tag:visible').count(), 0);
    // label and move as the demo user; the other account's key stays as it was
    await p.locator('#grid .photo').first().waitFor(); // the reload stays in Patrick
    await h.label(['IMG_4001.jpg']);
    assert.equal(await p.evaluate((k) => sessionStorage.getItem(k), OTHER), otherVal);
    await h.review();
    await h.apply();
    assert.equal(await p.evaluate((k) => sessionStorage.getItem(k), OTHER), otherVal, 'other account key unchanged after a move');
    // garbage under the demo user's own key
    for (const bad of ['not json', '{}', '[{"file":{"id":"p1"}}]']) {
      await p.evaluate(([k, v]) => sessionStorage.setItem(k, v), [DEMO, bad]);
      await p.reload();
      await p.locator('#app').waitFor({ state: 'visible' });
      await p.locator('#grid .pickgrid, #grid .photo').first().waitFor();
      assert.equal(await p.locator('#signinError').isHidden(), true, `sign-in error shown for saved data ${bad}`);
      assert.equal(await p.locator('#stagedBar').isHidden(), true, `something labeled from ${bad}`);
      assert.equal(await p.locator('#grid .tag:visible').count(), 0);
    }
    reportIf(h.errs);
  } finally {
    await h.ctx.close();
  }
});

test('S) signing out while sign-in is still loading ends on the sign-in screen with no error', { timeout: 60000 }, async () => {
  const mockSrc = fs.readFileSync(path.join(ROOT, 'mock.js'), 'utf8');
  const needle = 'async listFolder(id) {';
  assert.ok(mockSrc.includes(needle));
  const patched = mockSrc.replace(needle, `${needle} if (id === config.SORTED_FOLDER_ID) { await new Promise((r) => setTimeout(r, 1500)); window.__listDone = true; }`);
  const h = await fresh({
    setup: (p) => p.route(/\/mock\.js$/, (r) => r.fulfill({ status: 200, contentType: 'text/javascript; charset=utf-8', body: patched })),
  });
  const p = h.p;
  try {
    await p.goto(`${origin}/index.html?demo=1`);
    await p.locator('#app').waitFor({ state: 'visible' });
    await p.click('#signoutBtn');
    await p.waitForFunction(() => window.__listDone === true); // the slow listing has answered (into a signed-out app)
    await p.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))); // let its aftermath run
    assert.equal(await p.locator('#signin').isVisible(), true);
    assert.equal(await p.locator('#app').isHidden(), true);
    assert.equal(await p.locator('#signinError').isHidden(), true, `error text: ${await p.locator('#signinError').textContent()}`);
    reportIf(h.errs);
  } finally {
    await h.ctx.close();
  }
});

test('F) a batch where the only move is uncertain still shows it under Undo', { timeout: 60000 }, async () => {
  const h = await fresh();
  const p = h.p;
  try {
    await h.open();
    await h.patrick();
    const id = await h.idOf('IMG_4001.jpg');
    await h.label(['IMG_4001.jpg']);
    await h.review();
    await wrapBe(p, 'moveFile', { id, move: true });
    await p.click('#rvApply');
    await p.waitForFunction(() => /may have moved after all/.test(document.querySelector('#rvProgress').textContent));
    assert.match(await p.locator('#rvProgress').innerText(), /^0 moved\./);
    assert.equal(await p.locator('#undoBtn').innerText(), 'Undo last batch (1)');
    reportIf(h.errs);
  } finally {
    await h.ctx.close();
  }
});

/* ---------- round 4: undo edge cases, blocked storage, sign-out reset, preview focus, review edge cases, addresses, thumbnail retry ---------- */
const PNG_1X1 = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64');
const statusIs = (p, re) => p.waitForFunction((src) => new RegExp(src).test(document.querySelector('#status').textContent), re.source);
const undoBtnIs = (p, text) => p.waitForFunction((t) => document.querySelector('#undoBtn').textContent === t, text);
const noLoadNoise = (errs) => errs.filter((e) => !/^console: Failed to load resource/.test(e));

// Label, review, move, close the review window.
async function moveBatch(h, names) {
  await h.label(names);
  await h.review();
  await h.apply();
  await h.p.click('#rvCancel');
  await h.p.locator('#review').waitFor({ state: 'hidden' });
}

test('U-a1) Undo leaves out a photo deleted since and still puts the other back, with an alert', { timeout: 60000 }, async () => {
  const h = await fresh();
  const p = h.p;
  try {
    await h.open();
    await h.patrick();
    const ids = await Promise.all(['IMG_4001.jpg', 'IMG_4002.jpg'].map(h.idOf));
    await moveBatch(h, ['IMG_4001.jpg', 'IMG_4002.jpg']);
    await wrapBe(p, 'moveFile', { id: ids[0], status: 404 });
    await p.click('#undoBtn');
    await statusIs(p, /^Undo finished/);
    await undoBtnIs(p, 'Undo last batch');
    assert.match(await p.locator('#status').textContent(), /Undo finished\. 1 photo is back\. 1 photo was deleted since, or this Google account cannot open it any more, so it was left out of Undo: Jachowicz_MainHouse_Kitchen_0\d\.jpg\./);
    assert.ok(h.dialogs.some((m) => /^Undo finished/.test(m)), 'an alert was shown');
    assert.equal(await p.locator('#undoBtn').isDisabled(), true);
    assert.deepEqual(await h.where(ids[1]), { name: 'IMG_4002.jpg', dir: PATRICK });
    reportIf(h.errs);
  } finally {
    await h.ctx.close();
  }
});

test('U-a2) Undo with a server error keeps the batch for another try', { timeout: 60000 }, async () => {
  const h = await fresh();
  const p = h.p;
  try {
    await h.open();
    await h.patrick();
    const ids = await Promise.all(['IMG_4001.jpg', 'IMG_4002.jpg'].map(h.idOf));
    await moveBatch(h, ['IMG_4001.jpg', 'IMG_4002.jpg']);
    await wrapBe(p, 'moveFile', { id: ids[0], status: 500, message: 'Backend Error' });
    await p.click('#undoBtn');
    await statusIs(p, /^Undo finished/);
    await undoBtnIs(p, 'Undo last batch (1)');
    assert.match(await p.locator('#status').textContent(), /could not be moved back/);
    assert.equal(await p.locator('#undoBtn').isEnabled(), true);
    assert.deepEqual(await h.where(ids[1]), { name: 'IMG_4002.jpg', dir: PATRICK });
    assert.equal((await h.where(ids[0])).dir, KITCHEN);
    reportIf(h.errs);
  } finally {
    await h.ctx.close();
  }
});

test('U-a3) an uncertain move whose folder lookup says "gone" is left out of Undo, not "not where"', { timeout: 60000 }, async () => {
  const h = await fresh();
  const p = h.p;
  try {
    await h.open();
    await h.patrick();
    const id = await h.idOf('IMG_4001.jpg');
    await h.label(['IMG_4001.jpg']);
    await h.review();
    await wrapBe(p, 'moveFile', { id, move: true });
    await p.click('#rvApply');
    await p.waitForFunction(() => /may have moved after all/.test(document.querySelector('#rvProgress').textContent));
    await unwrapBe(p, 'moveFile');
    await p.click('#rvCancel');
    await p.locator('#review').waitFor({ state: 'hidden' });
    await undoBtnIs(p, 'Undo last batch (1)');
    await wrapBe(p, 'folderInfo', { id, status: 404 });
    await p.click('#undoBtn');
    await statusIs(p, /^Undo finished/);
    await undoBtnIs(p, 'Undo last batch');
    const text = await p.locator('#status').textContent();
    assert.match(text, /left out of Undo/);
    assert.doesNotMatch(text, /not where this batch would have put/);
    reportIf(h.errs);
  } finally {
    await h.ctx.close();
  }
});

test('U-b) a batch another tab saved while Undo ran is kept', { timeout: 60000 }, async () => {
  const h = await fresh();
  const p = h.p;
  try {
    await h.open();
    await h.patrick();
    await moveBatch(h, ['IMG_4001.jpg', 'IMG_4002.jpg']);
    await wrapBe(p, 'moveFile', { delay: 800 });
    await p.click('#undoBtn');
    await p.waitForFunction(() => document.querySelector('#undoBtn').disabled); // Undo is running
    await p.evaluate(() => {
      const log = JSON.parse(localStorage.getItem('sdh-sorter-log') || '[]');
      log.unshift({ time: '2099-01-01T00:00:00.000Z', user: 'x@y', moves: [{ id: 'zz', from: 'a', to: 'b', oldName: 'o.jpg', newName: 'n.jpg' }] });
      localStorage.setItem('sdh-sorter-log', JSON.stringify(log));
    });
    await statusIs(p, /^Undo finished/);
    await undoBtnIs(p, 'Undo last batch (1)');
    const stored = await p.evaluate(() => JSON.parse(localStorage.getItem('sdh-sorter-log')));
    assert.equal(stored.length, 1);
    assert.equal(stored[0].time, '2099-01-01T00:00:00.000Z');
    reportIf(h.errs);
  } finally {
    await h.ctx.close();
  }
});

test('X) when the browser will not save the Undo record: say so, keep Undo for this page, warn before leaving', { timeout: 90000 }, async () => {
  const blocked = await fresh({
    setup: (p) => p.addInitScript(() => {
      const orig = Storage.prototype.setItem;
      Storage.prototype.setItem = function setItem(k, v) {
        if (this === window.localStorage && k === 'sdh-sorter-log') throw new DOMException('The quota has been exceeded.', 'QuotaExceededError');
        return orig.call(this, k, v);
      };
    }),
  });
  const leaving = (p) => p.evaluate(() => { const e = new Event('beforeunload', { cancelable: true }); window.dispatchEvent(e); return e.defaultPrevented; });
  try {
    await blocked.open();
    await blocked.patrick();
    await blocked.label(['IMG_4001.jpg', 'IMG_4002.jpg']);
    await blocked.review();
    await blocked.apply();
    const prog = (await blocked.p.locator('#rvProgress').innerText()).trim();
    assert.ok(prog.endsWith('This browser would not save the Undo record, so Undo only works until this page is closed or reloaded.'), prog);
    assert.equal(await blocked.p.locator('#undoBtn').innerText(), 'Undo last batch (2)');
    assert.equal(await blocked.p.evaluate(() => window.__sorter.state.staged.size), 0);
    assert.equal(await leaving(blocked.p), true, 'leaving the page is warned about while Undo lives only in memory');
    reportIf(blocked.errs);
  } finally {
    await blocked.ctx.close();
  }
  const normal = await fresh();
  try {
    await normal.open();
    await normal.patrick();
    await moveBatch(normal, ['IMG_4001.jpg']);
    assert.equal(await leaving(normal.p), false, 'no warning when nothing is staged or busy and the record was saved');
    reportIf(normal.errs);
  } finally {
    await normal.ctx.close();
  }
});

test('O) sign out resets the panel to its start, and closes an open preview', { timeout: 90000 }, async () => {
  const h = await fresh();
  const p = h.p;
  try {
    await h.open();
    await h.patrick();
    await h.tile('IMG_4001.jpg').click();
    await p.selectOption('#clientSel', '__new');
    await p.fill('#newName', 'Zed');
    await p.selectOption('#clientSel', { label: JACH });
    await p.click('[data-type="Cottage"]');
    await p.click('[data-mode="construction"]');
    await p.selectOption('#conSel', { label: 'CONLEY PROJECT' });
    const before = await p.evaluate(() => ({ ...window.__sorter.state }));
    assert.ok(before.clientId && before.conId && before.mode === 'construction', 'the panel was changed before sign out');
    await p.click('#signoutBtn');
    await p.locator('#signin').waitFor({ state: 'visible' });
    await p.click('#signinBtn');
    await p.locator('#app').waitFor({ state: 'visible' });
    await p.locator('#grid .pickgrid, #grid .photo').first().waitFor();
    assert.equal(await p.locator('#clientSel').inputValue(), '');
    assert.equal(await p.locator('[data-mode="finished"]').getAttribute('aria-pressed'), 'true');
    assert.equal(await p.locator('[data-type="Main House"]').getAttribute('aria-pressed'), 'true');
    const after = await p.evaluate(() => ({ mode: window.__sorter.state.mode, clientId: window.__sorter.state.clientId, conId: window.__sorter.state.conId, newName: window.__sorter.state.newName }));
    assert.deepEqual(after, { mode: 'finished', clientId: '', conId: '', newName: '' });
    // sign out while a preview is open (clicked through the page, since a modal blocks real clicks)
    if (!(await p.locator('#grid .zoom').count())) await h.patrick();
    await p.locator('#grid .zoom').first().click();
    await p.locator('#preview').waitFor({ state: 'visible' });
    await p.evaluate(() => document.querySelector('#signoutBtn').click());
    await p.locator('#signin').waitFor({ state: 'visible' });
    assert.equal(await p.locator('#preview').evaluate((d) => d.open), false, 'the preview is closed after sign out');
    reportIf(h.errs);
  } finally {
    await h.ctx.close();
  }
});

test('P-h) focus stays inside the preview at both ends, and the arrows keep working', { timeout: 60000 }, async () => {
  const h = await fresh();
  const p = h.p;
  try {
    await h.open();
    await h.patrick();
    const lastButOne = await p.evaluate(() => window.__sorter.state.files ? window.__sorter.state.files[window.__sorter.state.files.length - 2].id : null);
    assert.ok(lastButOne);
    await p.locator(`[data-zoom="${lastButOne}"]`).click();
    await p.locator('#preview').waitFor({ state: 'visible' });
    await p.click('#pvNext');
    await p.waitForFunction(() => document.querySelector('#pvPos').textContent === '19 of 19');
    const inside = () => p.evaluate(() => ({ id: document.activeElement?.id, inDialog: document.querySelector('#preview').contains(document.activeElement) }));
    assert.deepEqual(await inside(), { id: 'pvPrev', inDialog: true });
    await p.keyboard.press('ArrowLeft');
    await p.waitForFunction(() => document.querySelector('#pvPos').textContent === '18 of 19');
    await p.locator('#preview').evaluate((d) => d.close());
    await p.locator(`[data-zoom="${await h.idOf('IMG_4002.jpg')}"]`).click();
    await p.locator('#preview').waitFor({ state: 'visible' });
    await p.click('#pvPrev');
    await p.waitForFunction(() => document.querySelector('#pvPos').textContent === '1 of 19');
    assert.deepEqual(await inside(), { id: 'pvNext', inDialog: true });
    reportIf(h.errs);
  } finally {
    await h.ctx.close();
  }
});

test('P-i) the previous photo is hidden while the next one loads', { timeout: 60000 }, async () => {
  let release;
  const gate = new Promise((r) => { release = r; });
  const h = await fresh({
    setup: (p) => p.route('**/slow-thumb.png', async (r) => { await gate; await r.fulfill({ status: 200, contentType: 'image/png', body: PNG_1X1 }); }),
  });
  const p = h.p;
  try {
    await h.open();
    const id = await h.idOf('IMG_4002.jpg');
    await p.evaluate((i) => { window.__sorter.state.be.nodes.get(i).thumb = '/slow-thumb.png'; }, id);
    await h.patrick();
    await zoomOf(h, 'IMG_4001.jpg').click();
    await p.locator('#preview').waitFor({ state: 'visible' });
    await p.waitForFunction(() => { const i = document.querySelector('#pvImg'); return i.complete && i.naturalWidth > 0 && !i.classList.contains('loading'); });
    await p.keyboard.press('ArrowRight');
    await p.waitForFunction(() => document.querySelector('#pvName').textContent === 'IMG_4002.jpg');
    const held = await p.evaluate(() => { const i = document.querySelector('#pvImg'); return { loading: i.classList.contains('loading'), vis: getComputedStyle(i).visibility }; });
    assert.deepEqual(held, { loading: true, vis: 'hidden' });
    release();
    await p.waitForFunction(() => { const i = document.querySelector('#pvImg'); return !i.classList.contains('loading') && i.naturalWidth > 0; });
    assert.equal(await p.evaluate(() => getComputedStyle(document.querySelector('#pvImg')).visibility), 'visible');
    reportIf(noLoadNoise(h.errs));
  } finally {
    release();
    await h.ctx.close();
  }
});

test('F2) the Undo question says "up to" only when a move was uncertain', { timeout: 90000 }, async () => {
  const u = await fresh();
  try {
    await u.open();
    await u.patrick();
    const ids = await Promise.all(['IMG_4001.jpg', 'IMG_4002.jpg'].map(u.idOf));
    await u.label(['IMG_4001.jpg', 'IMG_4002.jpg']);
    await u.review();
    await wrapBe(u.p, 'moveFile', { id: ids[0], move: true });
    await u.p.click('#rvApply');
    await u.p.waitForFunction(() => /moved\./.test(document.querySelector('#rvProgress').textContent) && !/Moving/.test(document.querySelector('#rvProgress').textContent));
    await unwrapBe(u.p, 'moveFile');
    await u.p.click('#rvCancel');
    await u.p.locator('#review').waitFor({ state: 'hidden' });
    await u.p.click('#undoBtn');
    await statusIs(u.p, /^Undo finished/);
    assert.ok(u.dialogs.some((m) => /^Put up to 2 photos back/.test(m)), `confirm texts: ${u.dialogs.join(' | ')}`);
    reportIf(u.errs);
  } finally {
    await u.ctx.close();
  }
  const n = await fresh();
  try {
    await n.open();
    await n.patrick();
    await moveBatch(n, ['IMG_4001.jpg', 'IMG_4002.jpg']);
    await n.p.click('#undoBtn');
    await statusIs(n.p, /^Undo finished/);
    const ask = n.dialogs.find((m) => /^Put /.test(m));
    assert.match(ask, /^Put 2 photos back/);
    assert.doesNotMatch(ask, /up to/);
    reportIf(n.errs);
  } finally {
    await n.ctx.close();
  }
});

test('R1) when every labeled photo is gone, Review says nothing is left and drops the labels', { timeout: 60000 }, async () => {
  const h = await fresh();
  const p = h.p;
  try {
    await h.open();
    await h.patrick();
    const ids = await Promise.all(['IMG_4001.jpg', 'IMG_4002.jpg'].map(h.idOf));
    await h.label(['IMG_4001.jpg', 'IMG_4002.jpg']);
    const unfinishedId = await h.folderId('Unfinished Projects');
    await p.evaluate(([list, to]) => { list.forEach((id) => { window.__sorter.state.be.nodes.get(id).parent = to; }); }, [ids, unfinishedId]);
    await p.click('#reviewBtn');
    await p.waitForFunction(() => document.querySelector('#rvSummary').textContent === 'Nothing left to move.');
    assert.equal(await p.locator('#rvApply').isHidden(), true);
    assert.match(await p.locator('#rvProgress').innerText(), /no longer in their folder/);
    assert.equal(await p.locator('#stagedBar').isHidden(), true);
    assert.deepEqual(await h.labelKeys(), []);
    reportIf(h.errs);
  } finally {
    await h.ctx.close();
  }
});

test('R2) a server error while checking the labeled photos moves nothing and keeps the labels', { timeout: 60000 }, async () => {
  const h = await fresh();
  const p = h.p;
  try {
    await h.open();
    await h.patrick();
    const patrickId = await h.folderId('Patrick (Photos to Sort)');
    const ids = await Promise.all(['IMG_4001.jpg', 'IMG_4002.jpg'].map(h.idOf));
    await h.label(['IMG_4001.jpg', 'IMG_4002.jpg']);
    await wrapBe(p, 'listFolder', { id: patrickId, status: 500, message: 'Backend Error' });
    await p.click('#reviewBtn');
    await p.waitForFunction(() => /Backend Error/.test(document.querySelector('#rvProgress').textContent));
    assert.match(await p.locator('#rvProgress').getAttribute('class'), /\bbad\b/);
    assert.equal(await p.locator('#rvApply').isHidden(), true);
    for (const id of ids) assert.equal((await h.where(id)).dir, PATRICK);
    assert.equal(await p.locator('#stagedBar').isVisible(), true);
    reportIf(h.errs);
  } finally {
    await h.ctx.close();
  }
});

test('A1) a hand-typed address (#f=ID) opens that folder', { timeout: 60000 }, async () => {
  const h = await fresh();
  const p = h.p;
  try {
    await h.open();
    const patrickId = await h.folderId('Patrick (Photos to Sort)');
    await p.evaluate((id) => { location.hash = `#f=${id}`; }, patrickId);
    await p.waitForFunction(() => document.querySelectorAll('#grid .photo').length === 19);
    assert.equal((await p.locator('#crumbs button[aria-current="page"]').innerText()).trim(), 'Patrick (Photos to Sort)');
    reportIf(h.errs);
  } finally {
    await h.ctx.close();
  }
});

test('A2) a folder lookup that fails for another reason is not called "gone"', { timeout: 60000 }, async () => {
  const probe = await fresh();
  let patrickId;
  try {
    await probe.open();
    patrickId = await probe.folderId('Patrick (Photos to Sort)');
  } finally {
    await probe.ctx.close();
  }
  assert.ok(patrickId);
  const mockSrc = fs.readFileSync(path.join(ROOT, 'mock.js'), 'utf8');
  const needle = 'async folderInfo(id) {';
  assert.ok(mockSrc.includes(needle));
  const patched = mockSrc.replace(needle, `${needle} if (id === ${JSON.stringify(patrickId)}) throw new Error('Google Drive did not answer.');`);
  const h = await fresh({
    setup: (p) => p.route(/\/mock\.js$/, (r) => r.fulfill({ status: 200, contentType: 'text/javascript; charset=utf-8', body: patched })),
  });
  try {
    await h.p.goto(`${origin}/index.html?demo=1#f=${patrickId}`);
    await h.p.locator('#signinError').waitFor({ state: 'visible' });
    assert.match(await h.p.locator('#signinError').innerText(), /did not answer/);
    assert.equal(await h.p.locator('#notice').isHidden(), true, 'no "could not be opened" notice');
    reportIf(h.errs);
  } finally {
    await h.ctx.close();
  }
});

test('T) a thumbnail that fails once is tried again and then shows its picture', { timeout: 60000 }, async () => {
  let hits = 0;
  const h = await fresh({
    setup: (p) => p.route('**/flaky-thumb.png', (r) => {
      hits += 1;
      return hits === 1 ? r.fulfill({ status: 500, body: 'no' }) : r.fulfill({ status: 200, contentType: 'image/png', body: PNG_1X1 });
    }),
  });
  const p = h.p;
  try {
    await h.open();
    const id = await h.idOf('IMG_4003.jpg');
    await p.evaluate((i) => { window.__sorter.state.be.nodes.get(i).thumb = '/flaky-thumb.png'; }, id);
    await h.patrick();
    await p.waitForFunction(() => {
      const t = [...document.querySelectorAll('#grid .photo')].find((el) => el.querySelector('.fname')?.textContent === 'IMG_4003.jpg');
      const i = t?.querySelector('img');
      return i && i.complete && i.naturalWidth > 0;
    }, null, { timeout: 10000 });
    assert.equal(hits, 2);
    assert.equal(await h.tile('IMG_4003.jpg').locator('.nothumb').count(), 0);
    assert.doesNotMatch(await p.locator('#folderCount').innerText(), /could not load/);
    reportIf(noLoadNoise(h.errs));
  } finally {
    await h.ctx.close();
  }
});

// Keep this one last, so every test that uses the shared page has run before it looks at what that page logged.
test('sign-in renewal is asked for while the click still allows a Google window, on folder clicks, Move these photos, Move and Undo', { timeout: 60000 }, async () => {
  const h = await fresh();
  const p = h.p;
  try {
    await h.open();
    // The demo has no ready(); add one that records the event being handled when it runs. window.event is the click
    // while its handler (and the promise steps right after it) run, and is gone once the code has waited on Drive or a
    // timer, which is when a browser may stop counting it as the click and block Google's sign-in window.
    await p.evaluate(() => {
      window.__readyCalls = [];
      window.__sorter.state.be.ready = () => { window.__readyCalls.push(window.event?.type || null); return Promise.resolve(); };
    });
    await h.patrick();
    await p.waitForFunction(() => window.__readyCalls.length >= 1);
    assert.deepEqual(await p.evaluate(() => window.__readyCalls), ['click'], 'folder click');
    await h.label(['IMG_4001.jpg']);
    await p.click('#reviewBtn');
    await p.locator('#rvApply').waitFor({ state: 'visible' });
    await p.click('#rvApply');
    await p.waitForFunction(() => /^Done\./.test(document.querySelector('#rvProgress').textContent));
    assert.deepEqual(await p.evaluate(() => window.__readyCalls), ['click', 'click', 'click'], 'folder click, Move these photos, Move');
    await p.click('#rvCancel');
    await p.click('#undoBtn');
    await p.waitForFunction(() => document.querySelector('#status').textContent.startsWith('Undo finished'));
    assert.deepEqual(await p.evaluate(() => window.__readyCalls), ['click', 'click', 'click', 'click'], 'and Undo');
    reportIf(h.errs);
  } finally {
    await h.ctx.close();
  }
});

test('no console errors, and a report of any cut-off text', () => {
  // Tile file names are cut with an ellipsis by design on small tiles. Tile labels (.tag) wrap, so they are not exempt.
  const tileCaptions = overflowSeen.filter((o) => o.tag === 'span' && /^fname$/.test(String(o.cls).trim()));
  const others = overflowSeen.filter((o) => !tileCaptions.includes(o));
  if (tileCaptions.length) {
    console.log(`Tile file-name ellipsis (by design, not failing): ${tileCaptions.length} cases, e.g. ${tileCaptions[0].text}`);
  }
  if (others.length) console.log('CUT-OFF TEXT:', JSON.stringify(others, null, 1));
  assert.deepEqual(problems, [], 'page console errors / page errors');
  assert.deepEqual(others, [], 'cut-off text on buttons, labels, inputs or other captions');
});
