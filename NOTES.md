# Spaces Photo Sorter

**Goal:** a simple web page where Spaces staff pick a Google Drive photo folder, label photos by client-house, project type, and room, and the tool moves them into the SOP's folders and renames them.

## Rules (from the Dropbox SOP, tags dropped on purpose)
- `SDH Project Photos > Client Name – Address > Project Type > Exterior | Aerial | Interior > category`
- File names: `ClientName_ProjectType_Category_##` (see `names.js` for each category's short name)
- Prints (high-quality versions): `SDH Project Photos > Prints > Client Name – Address > ...` same layout and same file names. Picking a folder with "print" in its path switches the tool to the Print version on its own; there is also a Version switch in the panel.
- Construction photos: `SDH Project Photos > Unfinished Projects > <project folder>`, names unchanged for now
- "Unknown" = set aside, nothing moves

## Done
- Naming logic and tests (`npm test`)
- Real Google Drive backend (`drive.js`), written but **not run against real Drive yet**
- Demo backend (`mock.js`, open `index.html?demo=1`), used to test the whole flow in a browser: select, label, review, move, rename, number, undo
- Placeholder folder tree for manual sorting: `PLACEHOLDER - SDH Project Photos/`

## Next
1. Google Cloud setup: OAuth client ID (Web), Drive API on, JavaScript origin = where the page is hosted. Paste the ID into `config.js`.
2. Pick a host (GitHub Pages is the simplest) and add its address as an allowed origin.
3. First real run on a small test folder, not the whole library.
4. Add the editors as test users on the Google consent screen (unverified app, up to 100 users, sign-in lasts about a week).

## Open problems / notes
- Photos are still uploading to Drive from Dropbox, so run on finished folders first.
- Thumbnails come from Drive's `thumbnailLink`. Not tried with real Drive yet. A thumbnail that will not load (expired link, no preview yet) now falls back to a plain tile with the file type, so a broken image never shows.
- Undo log lives in the browser (localStorage), so it is per person and per computer.

## Added 2026-12-15 (branch burn-12-15)
- Back and Forward move between folders. The address ends in `#f=<folder id>`, so a reload (or a copied link) opens the same folder. A link to a folder outside SDH Project Photos, or one that is gone or not shared, opens Pictures To Sort instead and says so above the photos.
- Labels not moved yet are kept for the tab (sessionStorage, per Google account). A reload, or signing in again after Google's hour runs out, brings them back. Closing the tab still drops them (the page warns first).
- Sign out button in the header (asks first if labels would be dropped; off while photos are moving).
- Two people sorting into the same room folder: right before moving, each destination folder is read again. If someone else took the planned numbers since the review, the batch moves on to the next free numbers and the result says so.
- Review skips photos someone else already moved or deleted since they were labeled (or whose folder was deleted), and removes their labels, so a photo is never renamed twice.
- If the connection drops so badly during a move that the page cannot tell whether Drive made it, the result says the photo may have moved, and the move is logged for Undo; Undo checks where the photo really is before moving it back.
- Folder clicks and Review renew a sign-in that is about to run out, while the click still lets Google open its window.
- Plain messages for two first-run traps: signing in with a Google account the folders are not shared with, and unticking the Drive box on Google's consent screen. Quota and rate limits keep Drive's own words.
- A thumbnail that will not load is tried once more, then becomes a plain file-type tile, and the folder line counts it.
- Open in Drive link: 28px tall with a mouse, 44px on touch screens and phone widths.
- Preview (round 2): a magnifier on each tile opens the photo bigger (Drive's 1600 px preview), with Previous/Next (also the arrow keys), Select, its label, and Open in Drive for any file. Escape closes it and keeps the selection. Videos say to open them in Drive to play.
- Construction photos keep their names (rule above), but the review now says when one has the same name as a file already in its project folder, or twice in the batch. Drive keeps both; nothing is overwritten.
- Hide labeled (round 3): once photos in a folder are labeled, a "Hide labeled" button takes them out of the grid, so a big folder shows only what is left to sort ("Show labeled (N)" brings them back). Select all, Shift-click ranges and the preview's arrows skip hidden photos, so a photo nobody can see is never relabeled by accident.
- Round 3 fixes: the Sign in button says "Signing in…" and cannot start a second Google window; Google's sign-in script starts loading when the page opens (so the click opens Google's window at once) and gives up after 20 s with a plain message. A renewal that fails says why when it can be fixed without reloading (pop-up blocked, window closed, Drive box unticked). Undo's result now shows above the photos (the status line is for screen readers only); a photo whose original folder is gone is named as such ("could not go back because the folder it came from is gone") instead of "deleted"; photos that were not where the batch put them are always reported, with a pop-up. A preview picture that failed stays "could not load" instead of a broken image. Folder links up to 30 levels deep open (was 8).
- Round 4: a running Undo shows how far it is above the photos ("Putting photos back: 10 of 80…") and its button says Undoing. Review fixes: the Sign in button keeps keyboard focus while it works (aria-disabled instead of disabled) and the sign-in screen announces "Signing in…"; a Google sign-in script that loads but is blocked or broken (ad blocker, Wi-Fi login page) now fails with plain words and the next click tries again, instead of being kept as loaded until a reload; a preview picture that failed is tried again each time the preview opens.
- Round 5 (two people sorting at once): Undo now checks every photo before putting it back. A photo someone else moved on or renamed since the batch is left as they made it and named in the result ("not where this batch would have put it"), and the batch closes. Before, Undo renamed such a photo back over the other person's change, or failed on it every time it was pressed, which also kept every older batch out of reach.
- Round 6: when the Google sign-in cannot be renewed partway through a Move, moving stops at once and says why; the photos not tried stay labeled (and survive a reload). Before, every remaining photo asked Google again and failed one by one. Undo stops the same way and keeps the rest of the batch for the next try.
- Round 7: once a sign-in renewal has failed, the other Drive calls still running stop at once with the same message instead of each asking Google again (each could open another Google window). A click still asks Google again.
- Round 8: Undo's result always starts with how many photos are back. When Undo stops because the sign-in could not be renewed, it says "Undo stopped" and why, counts only the photos it never got to as staying in Undo (and says so honestly when the record could not be saved), and names any real failure from before the stop on its own.
- Firefox: `npm run test:e2e:firefox` runs the same end-to-end tests in Playwright's Firefox (download it once with `npx playwright-core install firefox`).
- Safari: `npm run test:e2e:webkit` runs the same end-to-end tests in WebKit (Safari's engine). It uses the WebKit already in the Playwright folder when the exact build is not downloaded.
- Test with: `python3 -m http.server 8765` then `http://127.0.0.1:8765/index.html?demo=1`

## Live site
- https://dollrockjean.github.io/spaces-photo-sorter/ (GitHub Pages, public repo dollrockjean/spaces-photo-sorter, branch main root).
- The repo is flat (index.html, style.css, config.js, privacy.html, app.js, names.js, drive.js, mock.js at the root) and GitHub Pages serves it as is. Since 2026-12-11 the tests and these notes live in the same repo; the older PC-only copy (with a src/ folder) shares no history with GitHub and is out of date.
- Google Cloud project sdh-photo-sorter, OAuth client allows origins http://localhost:8765 and https://dollrockjean.github.io. Test users: dollrocco, tim.spacesdh, tracy.spacesdh (@gmail.com).

## Sorted folder (2026-10-26)
- Finished photos now go to `Sorted (Website Ready)` (ID in config.js SORTED_FOLDER_ID), inside SDH Project Photos. Source stays `Pictures To Sort`. Print versions go to Sorted > Prints. Construction still goes to SDH Project Photos > Unfinished Projects (made on first use).
- Client list in the panel is read from Sorted. The website sync script (spaces-website/drive-sync/Code.gs) reads the same folder and flags Drone Video files.
- A plain-language read-me Google Doc "!! READ ME FIRST - How the Photo Sorter Works" sits at the top of SDH Project Photos.
