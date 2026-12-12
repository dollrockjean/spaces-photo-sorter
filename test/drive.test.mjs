// Real Drive backend, with a fake fetch: retries, error words, pagination, hidden files. No network.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createDriveBackend, isRetryable, retryDelay, callbackMessage } from '../drive.js';

const FOLDER = 'application/vnd.google-apps.folder';

function reply(status, body, headers = {}) {
  return {
    ok: status >= 200 && status < 300,
    status,
    statusText: `status ${status}`,
    headers: { get: (k) => headers[k] ?? null },
    json: async () => body,
  };
}

function fakeDrive(answers) {
  const calls = [];
  const fetchFn = async (url, opts) => {
    calls.push({ url, opts });
    const next = answers.shift();
    if (next instanceof Error) throw next;
    return next;
  };
  const sleeps = [];
  const be = createDriveBackend({ fetchFn, sleep: async (ms) => { sleeps.push(ms); } });
  return { be, calls, sleeps };
}

test('rate limits and server errors are retried, other errors are not', () => {
  assert.equal(isRetryable(429), true);
  assert.equal(isRetryable(503), true);
  assert.equal(isRetryable(403, 'userRateLimitExceeded'), true);
  assert.equal(isRetryable(403, 'insufficientFilePermissions'), false);
  assert.equal(isRetryable(404), false);
});

test('retry pause follows Retry-After, else doubles', () => {
  assert.equal(retryDelay(1, '3'), 3000);
  assert.equal(retryDelay(1, null, () => 0), 1000);
  assert.equal(retryDelay(3, null, () => 0), 4000);
  assert.equal(retryDelay(20, null, () => 0), 16000);
});

test('a 429 then success still lists the folder', async () => {
  const { be, calls, sleeps } = fakeDrive([
    reply(429, { error: { message: 'Rate limit', errors: [{ reason: 'rateLimitExceeded' }] } }, { 'Retry-After': '2' }),
    reply(200, { files: [{ id: 'a', name: 'IMG_1.jpg', mimeType: 'image/jpeg' }] }),
  ]);
  const out = await be.listFolder('F');
  assert.equal(calls.length, 2);
  assert.deepEqual(sleeps, [2000]);
  assert.equal(out.files[0].name, 'IMG_1.jpg');
});

test('a permission error stops at once with Drive\'s words', async () => {
  const { be, calls } = fakeDrive([reply(403, { error: { message: 'No access', errors: [{ reason: 'insufficientFilePermissions' }] } })]);
  await assert.rejects(be.listFolder('F'), /Google Drive said: No access/);
  assert.equal(calls.length, 1);
});

test('repeated network failures end in a plain message, not a hang', async () => {
  const down = () => Object.assign(new Error('fetch failed'), { name: 'TypeError' });
  const { be, calls } = fakeDrive([down(), down(), down(), down()]);
  await assert.rejects(be.listFolder('F'), /Could not reach Google Drive/);
  assert.equal(calls.length, 4);
});

test('a timeout says Drive did not answer', async () => {
  const slow = () => Object.assign(new Error('timed out'), { name: 'TimeoutError' });
  const { be } = fakeDrive([slow(), slow(), slow(), slow()]);
  await assert.rejects(be.listFolder('F'), /did not answer/);
});

test('every request carries a timeout signal', async () => {
  const { be, calls } = fakeDrive([reply(200, { files: [] })]);
  await be.listFolder('F');
  assert.ok(calls[0].opts.signal);
});

test('pages are followed and non-photo files are counted, not dropped silently', async () => {
  const { be, calls } = fakeDrive([
    reply(200, {
      nextPageToken: 'p2',
      files: [
        { id: 'd', name: 'Kitchen', mimeType: FOLDER },
        { id: 'a', name: 'IMG_1.jpg', mimeType: 'image/jpeg' },
      ],
    }),
    reply(200, {
      files: [
        { id: 'r', name: 'Smith_MainHouse_Kitchen_07.dng', mimeType: 'application/octet-stream' },
        { id: 'v', name: 'DJI_1.MP4', mimeType: 'video/mp4', webViewLink: 'https://drive.google.com/file/d/v/view' },
      ],
    }),
  ]);
  const out = await be.listFolder('F');
  assert.equal(calls.length, 2);
  assert.match(calls[1].url, /pageToken=p2/);
  assert.deepEqual(out.folders.map((f) => f.name), ['Kitchen']);
  assert.deepEqual(out.files.map((f) => f.name), ['IMG_1.jpg', 'DJI_1.MP4']);
  assert.deepEqual(out.others, ['Smith_MainHouse_Kitchen_07.dng']);
  assert.equal(out.files[1].link, 'https://drive.google.com/file/d/v/view');
});

test('a move sends the new parent and new name', async () => {
  const { be, calls } = fakeDrive([reply(200, { id: 'a' })]);
  await be.moveFile('a', 'FROM', 'TO', 'Smith_MainHouse_Kitchen_01.jpg');
  assert.match(calls[0].url, /addParents=TO&removeParents=FROM/);
  assert.equal(calls[0].opts.method, 'PATCH');
  assert.equal(JSON.parse(calls[0].opts.body).name, 'Smith_MainHouse_Kitchen_01.jpg');
});

test('a not-a-test-user refusal gets plain words', () => {
  assert.match(callbackMessage({ error: 'access_denied' }), /test user/);
  assert.equal(callbackMessage({ error: 'x', error_description: 'Something' }), 'Something');
});

test('a move whose answer was lost, but which Drive made, counts as moved', async () => {
  const down = () => Object.assign(new Error('fetch failed'), { name: 'TypeError' });
  const { be, calls } = fakeDrive([down(), down(), down(), down(), reply(200, { parents: ['TO'], name: 'New_01.jpg' })]);
  await be.moveFile('a', 'FROM', 'TO', 'New_01.jpg');
  assert.equal(calls.length, 5);
  assert.match(calls[4].url, /fields=parents,name/);
});

test('a move that really failed still fails', async () => {
  const { be } = fakeDrive([
    reply(404, { error: { message: 'File not found' } }),
    reply(200, { parents: ['FROM'], name: 'IMG_1.jpg' }),
  ]);
  await assert.rejects(be.moveFile('a', 'FROM', 'TO', 'New_01.jpg'), /File not found/);
});

test('creating a folder is sent once, and a lost answer finds the folder instead of making a twin', async () => {
  const down = () => Object.assign(new Error('fetch failed'), { name: 'TypeError' });
  const { be, calls } = fakeDrive([
    reply(200, { files: [] }), // not there yet
    down(), // POST answer lost
    reply(200, { files: [{ id: 'K', name: 'Kitchen' }] }), // but Drive made it
  ]);
  assert.equal(await be.ensureFolder('P', 'Kitchen'), 'K');
  assert.deepEqual(calls.map((c) => c.opts.method || 'GET'), ['GET', 'POST', 'GET']);
});
