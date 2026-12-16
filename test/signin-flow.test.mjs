// Sign-in and token renewal in drive.js, with a fake Google sign-in client and a fake fetch. No network.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createDriveBackend } from '../drive.js';

function reply(status, body) {
  return { ok: status >= 200 && status < 300, status, statusText: `status ${status}`, headers: { get: () => null }, json: async () => body };
}

// A fake Google Identity client. `answer` decides what each token request does.
function fakeGoogle(answer) {
  const g = { requests: [], revoked: [], clients: [] };
  g.accounts = {
    oauth2: {
      initTokenClient(cfg) {
        const client = {
          cfg,
          requestAccessToken({ prompt }) {
            const n = g.requests.length + 1;
            g.requests.push(prompt);
            setTimeout(() => answer(cfg, n, prompt), 0);
          },
        };
        g.clients.push(client);
        return client;
      },
      revoke(t) { g.revoked.push(t); },
    },
  };
  globalThis.window = { google: g };
  globalThis.google = g;
  return g;
}

function backend(routes) {
  const calls = [];
  const fetchFn = async (url, opts) => {
    calls.push({ url, auth: opts.headers.Authorization, method: opts.method || 'GET' });
    return routes(url, opts, calls.length);
  };
  return { be: createDriveBackend({ fetchFn, sleep: async () => {} }), calls };
}

const okToken = (name) => (cfg) => cfg.callback({ access_token: name, expires_in: 3600 });

test('sign in asks Google once and then uses the token', async () => {
  const g = fakeGoogle(okToken('tok1'));
  const { be, calls } = backend(() => reply(200, { user: { emailAddress: 'a@b.c' } }));
  assert.deepEqual(await be.signIn(), { email: 'a@b.c' });
  assert.equal(g.requests.length, 1);
  assert.equal(calls[0].auth, 'Bearer tok1');
});

test('three parallel requests that all get a 401 share ONE renewal', async () => {
  let n = 0;
  const g = fakeGoogle((cfg) => cfg.callback({ access_token: `tok${++n}`, expires_in: 3600 }));
  const { be, calls } = backend((url, opts) => {
    if (url.includes('/about')) return reply(200, { user: { emailAddress: 'a@b.c' } });
    return opts.headers.Authorization === 'Bearer tok1' ? reply(401, { error: { message: 'expired' } }) : reply(200, { files: [] });
  });
  await be.signIn();
  const out = await Promise.all([be.listFolder('a'), be.listFolder('b'), be.listFolder('c')]);
  assert.equal(out.length, 3);
  assert.equal(g.requests.length, 2, 'one sign-in plus one shared renewal');
  assert.ok(calls.filter((c) => c.auth === 'Bearer tok2').length >= 3);
});

test('a renewal that fails says so in plain words and does not hang', async () => {
  fakeGoogle((cfg, n) => (n === 1 ? cfg.callback({ access_token: 'tok1', expires_in: 3600 }) : cfg.error_callback({ type: 'popup_failed_to_open' })));
  const { be } = backend((url) => (url.includes('/about') ? reply(200, { user: { emailAddress: 'a@b.c' } }) : reply(401, { error: { message: 'expired' } })));
  await be.signIn();
  // The cause the person can fix is named, not just "reload".
  await assert.rejects(be.listFolder('a'), (e) => e.auth === true && /needs renewing\. Google blocked its sign-in window\. Allow pop-ups/.test(e.message));
});

test('a renewal that fails for an unknown reason still says to reload', async () => {
  fakeGoogle((cfg, n) => (n === 1 ? cfg.callback({ access_token: 'tok1', expires_in: 3600 }) : cfg.error_callback({ type: 'unknown', message: 'boom' })));
  const { be } = backend((url) => (url.includes('/about') ? reply(200, { user: { emailAddress: 'a@b.c' } }) : reply(401, { error: { message: 'expired' } })));
  await be.signIn();
  await assert.rejects(be.listFolder('a'), (e) => e.auth === true && /sign-in ran out\. Reload the page/.test(e.message));
});

test('a renewal where the Drive box was unticked says to tick it, not to reload', async () => {
  fakeGoogle((cfg, n) => cfg.callback(n === 1 ? { access_token: 'tok1', expires_in: 3600 } : { access_token: 'tok2', expires_in: 3600, scope: 'email profile' }));
  const { be } = backend((url) => (url.includes('/about') ? reply(200, { user: { emailAddress: 'a@b.c' } }) : reply(401, { error: { message: 'expired' } })));
  await be.signIn();
  await assert.rejects(be.listFolder('a'), (e) => e.auth === true && /needs renewing\. Google sign-in did not give the photo sorter access to Drive\. Try again and tick the box/.test(e.message));
});

test('after a renewal fails, other Drive calls with the same sign-in stop at once instead of asking Google again', async () => {
  const g = fakeGoogle((cfg, n) => (n === 1 ? cfg.callback({ access_token: 'tok1', expires_in: 3600 }) : cfg.error_callback({ type: 'popup_failed_to_open' })));
  const { be } = backend((url) => (url.includes('/about') ? reply(200, { user: { emailAddress: 'a@b.c' } }) : reply(401, { error: { message: 'expired' } })));
  await be.signIn();
  await assert.rejects(be.listFolder('a'), /needs renewing/);
  const asked = g.requests.length;
  await assert.rejects(be.listFolder('b'), (e) => e.auth === true && /needs renewing\. Google blocked its sign-in window/.test(e.message));
  await assert.rejects(be.moveFile('f', 'FROM', 'TO', 'New_01.jpg'), /needs renewing/);
  assert.equal(g.requests.length, asked, 'Google was not asked again');
});

test('a move whose sign-in ran out is not checked with a second Drive call', async () => {
  fakeGoogle((cfg, n) => (n === 1 ? cfg.callback({ access_token: 'tok1', expires_in: 3600 }) : cfg.error_callback({ type: 'popup_closed' })));
  const { be, calls } = backend((url) => (url.includes('/about') ? reply(200, { user: { emailAddress: 'a@b.c' } }) : reply(401, { error: { message: 'expired' } })));
  await be.signIn();
  const before = calls.length;
  await assert.rejects(be.moveFile('f', 'FROM', 'TO', 'New_01.jpg'), /needs renewing\. The Google sign-in window was closed/);
  assert.equal(calls.length - before, 1, 'only the move itself was sent');
});

test('signing out while a renewal waits rejects it, and the next sign-in asks Google again', async () => {
  let hold = true;
  const g = fakeGoogle((cfg, n) => { if (n === 1) cfg.callback({ access_token: 'tok1', expires_in: 3600 }); else if (!hold) cfg.callback({ access_token: 'tok9', expires_in: 3600 }); });
  const { be } = backend((url) => (url.includes('/about') ? reply(200, { user: { emailAddress: 'a@b.c' } }) : reply(401, { error: { message: 'expired' } })));
  await be.signIn();
  const waiting = be.listFolder('a'); // 401, renewal never answered
  await new Promise((r) => setTimeout(r, 20));
  be.signOut();
  await assert.rejects(waiting, /sign-in ran out/);
  hold = false;
  const asked = g.requests.length;
  await be.signIn();
  assert.equal(g.requests.length, asked + 1, 'a fresh sign-in is not stuck behind the old renewal');
});

test('an answer that is cut off is retried, not shown as a raw error', async () => {
  fakeGoogle(okToken('tok1'));
  let tries = 0;
  const { be } = backend((url) => {
    if (url.includes('/about')) return reply(200, { user: { emailAddress: 'a@b.c' } });
    tries += 1;
    if (tries === 1) return { ok: true, status: 200, statusText: 'OK', headers: { get: () => null }, json: async () => { throw new TypeError('terminated'); } };
    return reply(200, { files: [] });
  });
  await be.signIn();
  assert.deepEqual((await be.listFolder('a')).files, []);
  assert.equal(tries, 2);
});

test('ready() renews a sign-in that is about to run out, and leaves a fresh one alone', async () => {
  let n = 0;
  const g = fakeGoogle((cfg) => cfg.callback({ access_token: `tok${++n}`, expires_in: n === 1 ? 300 : 3600 }));
  const { be } = backend(() => reply(200, { user: { emailAddress: 'a@b.c' } }));
  await be.signIn(); // token 1 lasts 5 minutes: inside the 10-minute window
  await be.ready();
  assert.equal(g.requests.length, 2);
  await be.ready(); // token 2 lasts an hour
  assert.equal(g.requests.length, 2);
});

test('an unticked Drive box at sign-in stops with plain words and makes no Drive call', async () => {
  fakeGoogle((cfg) => cfg.callback({ access_token: 'tok1', expires_in: 3600, scope: 'openid email' }));
  const { be, calls } = backend(() => reply(200, { user: { emailAddress: 'a@b.c' } }));
  await assert.rejects(be.signIn(), /tick the box that lets it see and edit your Google Drive files/);
  assert.equal(calls.length, 0);
});

test('a sign-in that grants Drive goes through', async () => {
  fakeGoogle((cfg) => cfg.callback({ access_token: 'tok1', expires_in: 3600, scope: 'https://www.googleapis.com/auth/drive' }));
  const { be, calls } = backend(() => reply(200, { user: { emailAddress: 'a@b.c' } }));
  assert.deepEqual(await be.signIn(), { email: 'a@b.c' });
  assert.equal(calls[0].auth, 'Bearer tok1');
});

test('sign out still clears the session when Google cannot revoke the token', async () => {
  const g = fakeGoogle(okToken('tok1'));
  g.accounts.oauth2.revoke = () => { throw new Error('gsi gone'); };
  const { be } = backend(() => reply(200, { user: { emailAddress: 'a@b.c' } }));
  await be.signIn();
  assert.doesNotThrow(() => be.signOut());
  // signed out: the next Drive call has no token and must ask Google again via a new sign-in, not reuse tok1
  await be.signIn();
  assert.equal(g.requests.length, 2);
});
