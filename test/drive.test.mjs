// Real Drive backend, with a fake fetch: retries, error words, pagination, hidden files. No network.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createDriveBackend, isRetryable, retryDelay, callbackMessage, isNoAccess, isMissingScope, missingDriveAccess } from '../drive.js';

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

test('a refusal keeps Drive\'s status, so the page can tell "no access" from a lost connection', async () => {
  const notFound = fakeDrive([reply(404, { error: { message: 'File not found: X.', errors: [{ reason: 'notFound' }] } })]);
  const e404 = await notFound.be.listFolder('X').catch((e) => e);
  assert.equal(e404.status, 404);
  assert.equal(isNoAccess(e404), true);

  const forbidden = fakeDrive([reply(403, { error: { message: 'No access', errors: [{ reason: 'insufficientFilePermissions' }] } })]);
  const e403 = await forbidden.be.listFolder('X').catch((e) => e);
  assert.equal(e403.reason, 'insufficientFilePermissions');
  assert.equal(isNoAccess(e403), true);

  // a rate limit that never lets up is not an access problem
  const rate = () => reply(403, { error: { message: 'Slow down', errors: [{ reason: 'userRateLimitExceeded' }] } });
  const limited = fakeDrive([rate(), rate(), rate(), rate()]);
  const eRate = await limited.be.listFolder('X').catch((e) => e);
  assert.equal(eRate.status, 403);
  assert.equal(isNoAccess(eRate), false);

  const down = () => Object.assign(new Error('fetch failed'), { name: 'TypeError' });
  const offline = fakeDrive([down(), down(), down(), down()]);
  assert.equal(isNoAccess(await offline.be.listFolder('X').catch((e) => e)), false);
  assert.equal(isNoAccess(new Error('plain')), false);
});

test('a sign-in answer without the Drive scope is caught; one with it, or with no scope list, is fine', () => {
  const drive = 'https://www.googleapis.com/auth/drive';
  assert.equal(missingDriveAccess({ access_token: 't', scope: 'email profile openid' }), true);
  assert.equal(missingDriveAccess({ access_token: 't', scope: '' }), true);
  assert.equal(missingDriveAccess({ access_token: 't', scope: `openid ${drive} email` }), false);
  assert.equal(missingDriveAccess({ access_token: 't', scope: drive }), false);
  // drive.file is a narrower scope, not the one this tool needs
  assert.equal(missingDriveAccess({ access_token: 't', scope: `${drive}.file` }), true);
  assert.equal(missingDriveAccess({ access_token: 't' }), false);
});

test('quota and daily limits are not blamed on the Google account', () => {
  for (const reason of ['dailyLimitExceeded', 'quotaExceeded', 'sharingRateLimitExceeded', 'rateLimitExceeded', '']) {
    assert.equal(isNoAccess({ status: 403, reason }), false, reason || '(no reason)');
  }
  for (const reason of ['insufficientFilePermissions', 'forbidden', 'appNotAuthorizedToFile']) {
    assert.equal(isNoAccess({ status: 403, reason }), true, reason);
  }
  // a token without the Drive scope is its own case, with its own message
  assert.equal(isNoAccess({ status: 403, reason: 'insufficientPermissions' }), false);
  assert.equal(isMissingScope({ status: 403, reason: 'insufficientPermissions' }), true);
  assert.equal(isMissingScope({ status: 403, reason: 'insufficientFilePermissions' }), false);
});

test('a move whose answer was lost and could not be checked is marked uncertain, not plainly failed', async () => {
  const down = () => Object.assign(new Error('fetch failed'), { name: 'TypeError' });
  // 4 tries of the move, then 4 tries of the check: all lost
  const { be, calls } = fakeDrive([down(), down(), down(), down(), down(), down(), down(), down()]);
  const err = await be.moveFile('P1', 'FROM', 'TO', 'New_01.jpg').catch((e) => e);
  assert.match(err.message, /Could not reach Google Drive/);
  assert.equal(err.uncertain, true);
  assert.equal(calls.length, 8);
  // a check that answers "not moved" is a certain failure
  const checked = fakeDrive([down(), down(), down(), down(), reply(200, { parents: ['FROM'], name: 'IMG_1.jpg' })]);
  const err2 = await checked.be.moveFile('P1', 'FROM', 'TO', 'New_01.jpg').catch((e) => e);
  assert.equal(err2.uncertain, undefined);
});

test('ids from the address are encoded, so they cannot change the request', async () => {
  const { be, calls } = fakeDrive([reply(200, { id: 'x', name: 'n', parents: ['p'] })]);
  await be.folderInfo('a/../about?x=1#y');
  assert.match(calls[0].url, /\/files\/a%2F\.\.%2Fabout%3Fx%3D1%23y\?fields=/);
});

test('a move Drive refused (404) is a sure failure even when the follow-up check fails too', async () => {
  const down = () => Object.assign(new Error('fetch failed'), { name: 'TypeError' });
  const { be } = fakeDrive([reply(404, { error: { message: 'File not found: P1.', errors: [{ reason: 'notFound' }] } }), down(), down(), down(), down()]);
  const err = await be.moveFile('P1', 'FROM', 'TO', 'New_01.jpg').catch((e) => e);
  assert.match(err.message, /File not found/);
  assert.equal(err.status, 404);
  assert.equal(err.uncertain, undefined);
});

test('a move that ended in a Drive server error, with the check also failing, stays in doubt', async () => {
  const s500 = () => reply(500, { error: { message: 'Backend Error', errors: [{ reason: 'backendError' }] } });
  const down = () => Object.assign(new Error('fetch failed'), { name: 'TypeError' });
  const { be } = fakeDrive([s500(), s500(), s500(), s500(), down(), down(), down(), down()]);
  const err = await be.moveFile('P1', 'FROM', 'TO', 'New_01.jpg').catch((e) => e);
  assert.equal(err.status, 500);
  assert.equal(err.uncertain, true);
});

test('a folder create that got a 500 and then shows up on the follow-up lookup is sent once and returns the existing id', async () => {
  const s500 = () => reply(500, { error: { message: 'Backend Error', errors: [{ reason: 'backendError' }] } });
  const { be, calls } = fakeDrive([
    reply(200, { files: [] }), // not there yet
    s500(), // the one POST
    reply(200, { files: [{ id: 'K', name: 'Kitchen' }] }), // Drive made it anyway
  ]);
  assert.equal(await be.ensureFolder('P', 'Kitchen'), 'K');
  assert.equal(calls.filter((c) => c.opts.method === 'POST').length, 1);
  assert.equal(calls.length, 3);
});

test('a 403 rateLimitExceeded from Drive is retried, then succeeds', async () => {
  const { be, calls, sleeps } = fakeDrive([
    reply(403, { error: { message: 'Rate Limit Exceeded', errors: [{ reason: 'rateLimitExceeded' }] } }),
    reply(200, { files: [{ id: 'a', name: 'IMG_1.jpg', mimeType: 'image/jpeg' }] }),
  ]);
  const out = await be.listFolder('F');
  assert.equal(calls.length, 2);
  assert.equal(sleeps.length, 1);
  assert.equal(out.files[0].name, 'IMG_1.jpg');
});

test('listFolder maps thumbnail sizes and links, and leaves them null when Drive sends none', async () => {
  const { be } = fakeDrive([reply(200, { files: [
    { id: 'a', name: 'A.jpg', mimeType: 'image/jpeg', thumbnailLink: 'https://x/y=s220', webViewLink: 'https://drive/a' },
    { id: 'b', name: 'B.jpg', mimeType: 'image/jpeg' },
  ] })]);
  const { files } = await be.listFolder('F');
  assert.ok(files[0].thumb.endsWith('=s320'));
  assert.ok(files[0].big.endsWith('=s1600'));
  assert.equal(files[0].link, 'https://drive/a');
  assert.equal(files[1].thumb, null);
  assert.equal(files[1].big, null);
  assert.equal(files[1].link, null);
});

test('a refused move whose photo is still in its old folder says the photo exists; if the check 404s too it does not', async () => {
  const notFound = () => reply(404, { error: { message: 'File not found: TO.', errors: [{ reason: 'notFound' }] } });
  const a = fakeDrive([notFound(), reply(200, { parents: ['FROM'], name: 'IMG_1.jpg' })]);
  const e1 = await a.be.moveFile('P1', 'FROM', 'TO', 'New_01.jpg').catch((e) => e);
  assert.equal(e1.status, 404);
  assert.equal(e1.fileExists, true);
  assert.equal(e1.uncertain, undefined);
  const b = fakeDrive([notFound(), notFound()]);
  const e2 = await b.be.moveFile('P1', 'FROM', 'TO', 'New_01.jpg').catch((e) => e);
  assert.equal(e2.status, 404);
  assert.equal(e2.fileExists, undefined);
  assert.equal(e2.uncertain, undefined);
});

test('folderInfo gives every parent, and null (not an empty list) when Drive hides the folder', async () => {
  const { be } = fakeDrive([
    reply(200, { id: 'x', name: 'n.jpg', parents: ['p1', 'p2'] }),
    reply(200, { id: 'y', name: 'm.jpg' }),
  ]);
  assert.deepEqual(await be.folderInfo('x'), { id: 'x', name: 'n.jpg', parent: 'p1', parents: ['p1', 'p2'] });
  assert.deepEqual(await be.folderInfo('y'), { id: 'y', name: 'm.jpg', parent: null, parents: null });
});
