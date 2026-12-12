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
