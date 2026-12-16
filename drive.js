// Real Google Drive backend: Google sign-in plus the Drive v3 REST API.
import { config } from './config.js';

const API = 'https://www.googleapis.com/drive/v3';
const FOLDER = 'application/vnd.google-apps.folder';
const SCOPE = 'https://www.googleapis.com/auth/drive';
const COMMON = 'supportsAllDrives=true&includeItemsFromAllDrives=true';

const q = (s) => s.replace(/\\/g, '\\\\').replace(/'/g, "\\'");

const GIS_TIMEOUT_MS = 20000; // Google's sign-in script
let gisLoading = null; // one load at a time; cleared on failure so the next click tries again

export function loadGis(timeoutMs = GIS_TIMEOUT_MS) {
  if (window.google?.accounts?.oauth2) return Promise.resolve();
  if (gisLoading) return gisLoading;
  gisLoading = new Promise((resolve, reject) => {
    const s = document.createElement('script');
    const fail = (msg) => {
      clearTimeout(timer);
      gisLoading = null;
      s.remove?.(); // the next try adds a fresh script
      reject(new Error(msg));
    };
    const timer = setTimeout(() => fail('Google sign-in did not load. Check the internet connection, then click Sign in again.'), timeoutMs);
    s.src = 'https://accounts.google.com/gsi/client';
    s.async = true;
    s.onload = () => {
      // Something answered, but it may not be Google's script (an ad blocker or a Wi-Fi login page).
      if (window.google?.accounts?.oauth2) { clearTimeout(timer); resolve(); }
      else fail('Google sign-in was blocked (an ad blocker or the network may be stopping it). Allow accounts.google.com, then click Sign in again.');
    };
    s.onerror = () => fail('Could not load Google sign-in. Check the internet connection, then click Sign in again.');
    document.head.appendChild(s);
  });
  return gisLoading;
}

// Start loading Google's sign-in script when the page opens, so a click on Sign in can open Google's window at once
// (a browser may block that window when the click had to wait on the network first). Errors show on the click.
export function preloadSignIn() {
  loadGis().catch(() => {});
}

// Plain words for Google's sign-in window errors (see SETUP.md).
export function signInMessage(err) {
  if (err?.type === 'popup_failed_to_open') return 'Google blocked the sign-in window. Allow pop-ups for this page, then click Sign in again.';
  if (err?.type === 'popup_closed') return 'Sign-in window was closed. Click Sign in again.';
  return err?.message || 'Sign-in did not finish. Click Sign in again.';
}

// Plain words for errors Google sends back after its window closes.
export function callbackMessage(resp) {
  if (resp?.error === 'access_denied') return 'Google sign-in was not allowed. Ask Rocco to add this Google account as a test user.';
  return resp?.error_description || resp?.error || 'Sign-in did not finish. Click Sign in again.';
}

// Google's sign-in window lets people untick the Drive box. The answer then has a token without Drive access,
// and every Drive call would fail later with a confusing error, so check the granted scopes up front.
// (An answer without a scope list is taken as granted.)
export function missingDriveAccess(resp) {
  if (typeof resp?.scope !== 'string') return false;
  return !resp.scope.split(/\s+/).includes(SCOPE);
}
export const NO_DRIVE_BOX = 'Google sign-in did not give the photo sorter access to Drive. Click Sign in again and tick the box that lets it see and edit your Google Drive files.';

// True when Drive refused because this Google account cannot open the file or folder (not found or no permission).
// Only these reasons: a quota or rate limit is also a 403, and must keep Drive's own words, not blame the account.
const NO_ACCESS_REASONS = ['forbidden', 'insufficientFilePermissions', 'appNotAuthorizedToFile', 'notFound'];
export function isNoAccess(err) {
  if (err?.status === 404) return true;
  return err?.status === 403 && NO_ACCESS_REASONS.includes(err.reason || '');
}

// True when the token itself lacks Drive access (the Drive box was unticked at sign-in).
export function isMissingScope(err) {
  return err?.status === 403 && err.reason === 'insufficientPermissions';
}

const TIMEOUT_MS = 30000; // one Drive request
const SIGNIN_TIMEOUT_MS = 120000; // the Google window
const RETRIES = 4;
const RATE_REASONS = ['rateLimitExceeded', 'userRateLimitExceeded'];

// Should this Drive answer be tried again after a pause?
export function isRetryable(status, reason = '') {
  if (status === 429 || status >= 500) return true;
  return status === 403 && RATE_REASONS.includes(reason);
}

// Pause before try number `attempt` (1, 2, 3...): Drive's Retry-After if given, else 1 s, 2 s, 4 s... plus a little jitter.
export function retryDelay(attempt, retryAfter, rand = Math.random) {
  const secs = Number(retryAfter);
  if (retryAfter != null && retryAfter !== '' && Number.isFinite(secs)) return Math.min(secs, 60) * 1000;
  return Math.min(2 ** (attempt - 1) * 1000, 16000) + Math.floor(rand() * 400);
}

export function createDriveBackend({ fetchFn = (...a) => fetch(...a), sleep = (ms) => new Promise((r) => setTimeout(r, ms)) } = {}) {
  let token = null;
  let expiresAt = 0;
  let tokenClient = null;
  let pending = null;
  let refreshing = null; // one shared refresh, so parallel moves never ask Google twice
  let gen = 0; // bumps on sign-in and sign-out, so a late answer from an old sign-in client is ignored
  let renewFailed = null; // { token, err }: a renewal already failed for this token, so other calls stop at once

  function requestToken(prompt) {
    if (refreshing) return refreshing;
    refreshing = new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending = null;
        reject(new Error('Google sign-in did not answer. Click Sign in again.'));
      }, SIGNIN_TIMEOUT_MS);
      pending = {
        resolve: () => { clearTimeout(timer); pending = null; resolve(); },
        reject: (e) => { clearTimeout(timer); pending = null; reject(e); },
      };
      try {
        tokenClient.requestAccessToken({ prompt });
      } catch (e) {
        pending.reject(e);
      }
    }).finally(() => { refreshing = null; });
    return refreshing;
  }

  async function renew() {
    try {
      await requestToken('');
    } catch (e) {
      // Say what actually stopped the renewal when it is something the person can fix without reloading.
      const why = {
        popup_failed_to_open: 'Google blocked its sign-in window. Allow pop-ups for this page, then try again.',
        popup_closed: 'The Google sign-in window was closed before it finished. Try again, and finish signing in there.',
        no_drive_box: NO_DRIVE_BOX.replace('Click Sign in again', 'Try again'),
      }[e?.kind];
      const err = new Error(why ? `Your Google sign-in needs renewing. ${why}` : 'Your Google sign-in ran out. Reload the page and sign in again.');
      err.auth = true; // callers must not try more Drive calls with this sign-in
      err.cause = e;
      renewFailed = { token, err };
      throw err;
    }
  }

  // opts.once: do not resend after a lost answer or a server error (used to create folders, which is not repeat-safe).
  async function api(path, { once = false, ...opts } = {}, renewed = false) {
    for (let attempt = 1; ; attempt += 1) {
      let res;
      const used = token;
      try {
        res = await fetchFn(path.startsWith('http') ? path : API + path, {
          ...opts,
          signal: opts.signal || AbortSignal.timeout(TIMEOUT_MS),
          headers: { Authorization: `Bearer ${used}`, 'Content-Type': 'application/json', ...(opts.headers || {}) },
        });
      } catch (e) {
        // Network drop or timeout. Reads and moves are safe to resend: a move to the same folder with the same name
        // changes nothing the second time.
        if (!once && attempt < RETRIES) { await sleep(retryDelay(attempt)); continue; }
        throw new Error(e?.name === 'TimeoutError' ? 'Google Drive did not answer. Check the internet connection and try again.' : 'Could not reach Google Drive. Check the internet connection and try again.');
      }
      if (res.status === 401 && !renewed) {
        // A renewal that already failed for this sign-in is not asked again by every call still running (each would
        // open another Google window); a click asks again through ready().
        if (token === used && renewFailed?.token === used) throw renewFailed.err;
        if (token === used) await renew(); // else another request already renewed it
        return api(path, { once, ...opts }, true);
      }
      if (res.ok) {
        if (res.status === 204) return null;
        try {
          return await res.json();
        } catch {
          // The answer was cut off, or the 30 s limit hit while reading it: same as a lost answer.
          if (!once && attempt < RETRIES) { await sleep(retryDelay(attempt)); continue; }
          throw new Error('Google Drive sent an answer that could not be read. Check the internet connection and try again.');
        }
      }
      let msg = res.statusText;
      let reason = '';
      try {
        const err = (await res.json()).error;
        msg = err.message || msg;
        reason = err.errors?.[0]?.reason || '';
      } catch { /* keep statusText */ }
      if (isRetryable(res.status, reason) && attempt < RETRIES && !(once && res.status >= 500)) {
        await sleep(retryDelay(attempt, res.headers?.get?.('Retry-After')));
        continue;
      }
      const err = new Error(`Google Drive said: ${msg || `error ${res.status}`}`);
      err.status = res.status;
      err.reason = reason;
      throw err;
    }
  }

  async function listAll(query, fields) {
    const out = [];
    let pageToken = '';
    do {
      const url = `/files?q=${encodeURIComponent(query)}&fields=nextPageToken,files(${fields})&pageSize=1000&orderBy=name_natural&${COMMON}${pageToken ? `&pageToken=${encodeURIComponent(pageToken)}` : ''}`;
      const page = await api(url);
      out.push(...(page.files || []));
      pageToken = page.nextPageToken || '';
    } while (pageToken);
    return out;
  }

  return {
    async signIn() {
      await loadGis();
      const mine = ++gen;
      tokenClient = google.accounts.oauth2.initTokenClient({
        client_id: config.CLIENT_ID,
        scope: SCOPE,
        callback: (resp) => {
          if (mine !== gen) return; // a late answer from before sign-out or a newer sign-in
          if (resp.error) pending?.reject(new Error(callbackMessage(resp)));
          else if (missingDriveAccess(resp)) pending?.reject(Object.assign(new Error(NO_DRIVE_BOX), { kind: 'no_drive_box' }));
          else {
            token = resp.access_token;
            expiresAt = Date.now() + (Number(resp.expires_in) || 3600) * 1000;
            pending?.resolve();
          }
        },
        error_callback: (err) => {
          if (mine !== gen) return;
          const e = new Error(signInMessage(err));
          e.kind = err?.type || ''; // popup_failed_to_open, popup_closed...
          pending?.reject(e);
        },
      });
      await requestToken('select_account');
      const about = await api('/about?fields=user(emailAddress)');
      return { email: about.user.emailAddress };
    },

    // Call from a button click before a long job: renews a sign-in that is about to run out,
    // while the click still lets Google open its window.
    async ready() {
      if (tokenClient && Date.now() > expiresAt - 10 * 60 * 1000) await renew();
    },

    signOut() {
      try {
        if (token) google.accounts.oauth2.revoke(token);
      } catch { /* Google's script gone or the token already dead: still sign out here */ }
      gen += 1;
      pending?.reject(new Error('Signed out.'));
      refreshing = null;
      token = null;
      expiresAt = 0;
      tokenClient = null;
    },

    async folderInfo(id) {
      const f = await api(`/files/${encodeURIComponent(id)}?fields=id,name,parents&supportsAllDrives=true`);
      // parents is left out when this account cannot see the folder: then it is null ("cannot tell"), not [].
      return { id: f.id, name: f.name, parent: f.parents?.[0] || null, parents: Array.isArray(f.parents) ? f.parents : null };
    },

    async listFolder(id) {
      const items = await listAll(
        `'${q(id)}' in parents and trashed=false`,
        'id,name,mimeType,thumbnailLink,webViewLink',
      );
      const folders = items.filter((f) => f.mimeType === FOLDER).map((f) => ({ id: f.id, name: f.name }));
      const isMedia = (f) => f.mimeType.startsWith('image/') || f.mimeType.startsWith('video/');
      // Everything else (RAW files Drive does not recognize, PDFs, shortcuts) is not shown, but counted and its
      // names kept so new numbers never repeat one already in the folder.
      const others = items.filter((f) => f.mimeType !== FOLDER && !isMedia(f)).map((f) => f.name);
      const files = items
        .filter((f) => f.mimeType !== FOLDER && isMedia(f))
        .map((f) => ({
          id: f.id,
          name: f.name,
          mimeType: f.mimeType,
          parent: id,
          thumb: f.thumbnailLink ? f.thumbnailLink.replace(/=s\d+$/, '=s320') : null,
          big: f.thumbnailLink ? f.thumbnailLink.replace(/=s\d+$/, '=s1600') : null, // for the preview
          link: f.webViewLink || null,
        }));
      return { folders, files, others };
    },

    async findChild(parentId, name) {
      const hits = await listAll(
        `'${q(parentId)}' in parents and name='${q(name)}' and mimeType='${FOLDER}' and trashed=false`,
        'id,name',
      );
      return hits[0]?.id || null;
    },

    async ensureFolder(parentId, name) {
      const found = await this.findChild(parentId, name);
      if (found) return found;
      try {
        const created = await api(`/files?fields=id&supportsAllDrives=true`, {
          method: 'POST',
          body: JSON.stringify({ name, mimeType: FOLDER, parents: [parentId] }),
          once: true, // a lost answer must not create a second folder with the same name
        });
        return created.id;
      } catch (e) {
        const made = await this.findChild(parentId, name).catch(() => null);
        if (made) return made;
        throw e;
      }
    },

    async moveFile(id, fromParent, toParent, newName) {
      try {
        await api(`/files/${encodeURIComponent(id)}?addParents=${encodeURIComponent(toParent)}&removeParents=${encodeURIComponent(fromParent)}&supportsAllDrives=true&fields=id`, {
          method: 'PATCH',
          body: JSON.stringify({ name: newName }),
        });
      } catch (e) {
        // The answer may have been lost after Drive already made the move. Check before calling it failed,
        // so the file is logged for Undo and never renamed a second time.
        if (e.auth) throw e; // sign-in is gone: a second Drive call would only open a second Google window
        let now = null;
        try {
          now = await api(`/files/${encodeURIComponent(id)}?fields=parents,name&supportsAllDrives=true`);
        } catch {
          // Could not check either. A lost answer (no status: dropped connection, timeout, cut-off reply) or a Drive
          // server error leaves the move in doubt; a refusal Drive actually sent (404, 403...) means it did not happen. In doubt, say so,
          // so the page logs it for Undo (Undo checks where the file really is) and does not claim it surely failed.
          if (e.status === undefined || e.status >= 500) e.uncertain = true; // a server error can land after the move
          throw e;
        }
        if (now?.parents?.includes(toParent) && now.name === newName) return;
        e.fileExists = true; // the photo is there, so a refusal was about a folder (gone, or not shared)
        throw e;
      }
    },
  };
}
