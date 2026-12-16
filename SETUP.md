# Setting up Google sign-in

The page needs one setting to sign in with Google: `CLIENT_ID` in `config.js`. Everything else is already in place.

A client ID is not a secret. Google shows it to every visitor of the page, so it is fine in this public repo. Never put a **client secret** or an API key here; this page does not need either.

## Where things stand (from NOTES.md, 2026-10-19; not re-checked in Google Cloud)

- `config.js` already holds a client ID from the Google Cloud project **sdh-photo-sorter** (added 2026-10-19).
- The live page is https://dollrockjean.github.io/spaces-photo-sorter/ (GitHub Pages, branch `main`, repo root).
- That client allows these JavaScript origins: `https://dollrockjean.github.io` and `http://localhost:8765`.
- Test users on the consent screen: Rocco, Tim and Tracy's Gmail accounts.
- Not done yet: the first real run on a small test folder.

## If you ever need a new client ID

1. Google Cloud console, project **sdh-photo-sorter** (or a new one).
2. APIs & Services > Library > turn on **Google Drive API**.
3. APIs & Services > OAuth consent screen: type External, add each person who will use the tool under **Test users**.
4. APIs & Services > Credentials > Create credentials > **OAuth client ID** > type **Web application**.
   - Authorized JavaScript origins: the page's address with no path, for example `https://dollrockjean.github.io`. Add `http://localhost:8765` to test on a computer.
   - Leave redirect URIs empty.
5. Copy the client ID (it ends in `.apps.googleusercontent.com`) into `config.js`:

   ```js
   CLIENT_ID: 'PASTE-HERE.apps.googleusercontent.com',
   ```

6. Upload the changed `config.js` to the repo. Pages updates within a minute or two.

With `CLIENT_ID` empty, the page says sign-in is not set up and offers the demo.

## Moving to a different host

Add the new address (scheme and host only, no path) as another Authorized JavaScript origin on the same client ID. Nothing in the code changes.

## Sign-in errors you might see

| Message on the page | What it means | Fix |
| --- | --- | --- |
| Google blocked the sign-in window | The browser blocked the popup | Allow popups for the page, then click Sign in again |
| Sign-in window was closed | The person closed the Google window | Click Sign in again |
| Error 400: origin_mismatch (inside the Google window) | The page's address is not an allowed origin | Add it in step 4 |
| Error 403: access_denied (inside the Google window) | The account is not a test user | Add it under Test users in step 3 |
| Google sign-in did not give the photo sorter access to Drive | On Google's consent screen the Drive box was left unticked | Click Sign in again and tick the box that lets it see and edit Google Drive files |
| This Google account (...) cannot open the SDH Project Photos folders | The account is signed in but the folders are not shared with it (often the wrong Google account) | Sign out, sign in with the account the folder is shared with, or share SDH Project Photos with that account |
| Google Drive said: ... | Drive refused a request (a limit was hit, or something else went wrong) | Try again; check the person can open SDH Project Photos in Drive |

Sign-in lasts about an hour per tab. Clicking a folder, "Move these photos now", Move or Undo near the end of that hour renews it first (Google may flash its window). If it still runs out, the page says so: reload and sign in again. If the renewal was stopped by something fixable (pop-ups blocked, Google's window closed, the Drive box unticked), the message says that instead, and trying the click again is enough. Labels not moved yet are kept through the reload. While the app is unverified, Google also asks each person to sign in again about once a week.

Sign out (top right) ends the session in this tab and takes back the page's Drive access, so the next sign-in shows Google's consent screen again.

## Testing without Google

- Demo mode: open the page with `?demo=1`. Fake folders and photos, nothing touches Drive.
- `npm test`: naming rules, the Drive connection (with a fake Drive), and the sign-in messages.
- `npm run test:e2e`: the whole demo flow in a hidden Edge window (needs `npm install` once).
- `npm run test:e2e:firefox`: the same in Firefox (hidden; needs `npx playwright-core install firefox` once).
- `npm run test:e2e:webkit`: the same in WebKit, Safari's engine (hidden too; needs Playwright's WebKit, `npx playwright-core install webkit`, if none is on the computer).
