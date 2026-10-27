# Spaces Photo Sorter

**Goal:** a simple web page where Spaces staff pick a Google Drive photo folder, label photos by client-house, project type, and room, and the tool moves them into the SOP's folders and renames them.

## Rules (from the Dropbox SOP, tags dropped on purpose)
- `SDH Project Photos > Client Name – Address > Project Type > Exterior | Aerial | Interior > category`
- File names: `ClientName_ProjectType_Category_##` (see `src/names.js` for each category's short name)
- Prints (high-quality versions): `SDH Project Photos > Prints > Client Name – Address > ...` same layout and same file names. Picking a folder with "print" in its path switches the tool to the Print version on its own; there is also a Version switch in the panel.
- Construction photos: `SDH Project Photos > Unfinished Projects > <project folder>`, names unchanged for now
- "Unknown" = set aside, nothing moves

## Done
- Naming logic and tests (`node --test test/names.test.mjs`, 6 pass)
- Real Google Drive backend (`src/drive.js`), written but **not run against real Drive yet**
- Demo backend (`src/mock.js`, open `index.html?demo=1`), used to test the whole flow in a browser: select, label, review, move, rename, number, undo
- Placeholder folder tree for manual sorting: `PLACEHOLDER - SDH Project Photos/`

## Next
1. Google Cloud setup: OAuth client ID (Web), Drive API on, JavaScript origin = where the page is hosted. Paste the ID into `config.js`.
2. Pick a host (GitHub Pages is the simplest) and add its address as an allowed origin.
3. First real run on a small test folder, not the whole library.
4. Add the editors as test users on the Google consent screen (unverified app, up to 100 users, sign-in lasts about a week).

## Open problems / notes
- Photos are still uploading to Drive from Dropbox, so run on finished folders first.
- Thumbnails come from Drive's `thumbnailLink`. Not tried with real Drive yet. Videos may show a plain tile if Drive has no thumbnail.
- Undo log lives in the browser (localStorage), so it is per person and per computer.
- Test with: `python3 -m http.server 8765` then `http://127.0.0.1:8765/index.html?demo=1`

## Live site
- https://dollrockjean.github.io/spaces-photo-sorter/ (GitHub Pages, public repo dollrockjean/spaces-photo-sorter, branch main root).
- The repo holds a FLAT copy: index.html, style.css, config.js, privacy.html, app.js, names.js, drive.js, mock.js (src/ files moved to the root, imports changed to ./). To update: edit here, copy files flat, upload at github.com/dollrockjean/spaces-photo-sorter/upload.
- Google Cloud project sdh-photo-sorter, OAuth client allows origins http://localhost:8765 and https://dollrockjean.github.io. Test users: dollrocco, tim.spacesdh, tracy.spacesdh (@gmail.com).

## Sorted folder (2026-10-26)
- Finished photos now go to `Sorted (Website Ready)` (ID in config.js SORTED_FOLDER_ID), inside SDH Project Photos. Source stays `Pictures To Sort`. Print versions go to Sorted > Prints. Construction still goes to SDH Project Photos > Unfinished Projects (made on first use).
- Client list in the panel is read from Sorted. The website sync script (spaces-website/drive-sync/Code.gs) reads the same folder and flags Drone Video files.
- A plain-language read-me Google Doc "!! READ ME FIRST - How the Photo Sorter Works" sits at the top of SDH Project Photos.
