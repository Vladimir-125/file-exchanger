# Known Gaps Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Close the four known gaps from PR #11: scanner-proof account confirmation, owner-safe confirmation, background encryption of protected uploads, and a direct receiver that neither runs out of memory nor trusts peer file names.

**Architecture:** Confirmation moves from `GET /confirm/:token` to a page plus `POST /api/auth/confirm` that checks the password stored with the token. `transfers.complete` hands protected uploads to a background finaliser and a new `status` route reports the result. The data-channel protocol gains a `ready`/`refuse` handshake and pluggable receive sinks (memory up to 1 GB, a folder via `showDirectoryPicker` above that).

**Tech Stack:** Node 22, TypeScript via `tsx`, Express 5, Drizzle + better-sqlite3, `node:test`; plain ES modules in `public/js`.

**Spec:** `docs/superpowers/specs/2026-12-01-known-gaps-design.md`

## Global Constraints

- No build step, no CDN, no new runtime dependency.
- No wording that compares the project with another product.
- `public/js/upload.js`, `public/js/direct.js` and the new `public/js/fileName.js` stay DOM-free (imported by Node tests).
- API errors stay `{ "error": { "code", "message" } }`.
- In-memory receive limit: `MEMORY_LIMIT = 1024 ** 3` bytes, a fixed constant.
- `npm test` must be green with clean output after every task.
- Commit messages: single line, lowercase `add:`/`update:`/`fix:`/`delete:`/`docs:` prefix, no trailers.

## Review Focus

- A confirmation link opened again after it was used (other tab, scanner after the owner): `404 invalid_token`, and the page tells the person to sign in instead of showing a broken form. (Task 1)
- The server restarts while a protected upload is encrypting: polling ends with `upload_lost` shown to the person, never polls forever. (Task 2)
- Someone without the upload token asks for the status: `403 bad_token`, the key is never revealed. (Task 2)
- Two files with the same name in one transfer, or a name already in the chosen folder: saved as `name (2).ext`, nothing overwritten. (Task 3)
- The receiver refuses and the sender chooses "Upload instead": the receiver's socket stays open and it switches to the stored download. (Task 4)

---

### Task 1: Confirm an account with its password

**Files:**
- Modify: `src/services/users.ts`, `src/routes/auth.ts`, `src/app.ts`, `src/services/transfers.ts` (cleanup), `public/index.html`, `public/js/main.js`, `public/js/account.js`, `public/js/api.js`
- Test: `test/auth.test.ts`, `test/helpers.ts`, `test/upload.test.ts`, `test/download.test.ts`
- Docs: `README.md` and `CLAUDE.md` where they describe confirmation

**Interfaces:**
- Produces: `users.confirm(token: string, password: string): Promise<User>` (throws `HttpError(404,'invalid_token')`, `HttpError(401,'wrong_password')`); `POST /api/auth/confirm {token,password}` → `200 {user}` + new session; `GET /confirm/:token` → `index.html`, no state change; `signIn(t: TestApp, email?: string): Promise<CookieJar>` exported from `test/helpers.ts` (signup + POST confirm, password `password1`); `api.confirm(token, password)` in `public/js/api.js`.

- [ ] **Step 1: Write the failing tests** in `test/auth.test.ts` (replace the GET-confirm tests):
  - `GET /confirm/<token> serves the page and confirms nothing`: status 200, body matches `<title>File Exchanger</title>`, then login is still `403 email_unconfirmed`.
  - `POST /api/auth/confirm with the wrong password is 401 wrong_password and the link still works`: then the right password → 200 `{ user: { id, name: 'Ann', email } }`, `set-cookie` has `fx_sid=`, `/api/me` returns the user.
  - `a used link is 404 invalid_token`; `an unknown or expired link is 404 invalid_token` (expired: advance injected `now` by 24 h + 1 ms).
  - `signing up again keeps the older link`: two signups for one unconfirmed email with passwords `p1-aaaaaaa` and `p2-bbbbbbb`; link 1 accepts only `p1-…`, link 2 only `p2-…`; confirming link 1 makes link 2 `404`, and login works with `p1-…` and name from signup 1.
  - `a stranger's signup cannot be confirmed with the owner's password`: stranger signs up with password S; owner confirms the stranger's link with password O → `401`.
  - `the mail says to ignore it if you did not sign up`: text includes `If you did not sign up, ignore this message.`
  - `cleanup removes expired confirmation tokens`: after expiry + `t.deps.transfers.cleanup()`, `emailTokens` has no rows.
  - `confirm is rate limited with the auth limiter` (follow the existing rate-limit test pattern).
- [ ] **Step 2: Run** `node --import tsx --test test/auth.test.ts` — expected: the new tests FAIL.
- [ ] **Step 3: Implement.**
  - `users.ts`: `sendConfirmation` no longer deletes older tokens. Mail text becomes exactly:
    `Hi ${name},\n\nConfirm your email address to finish creating your account:\n\n${baseUrl}/confirm/${token}\n\nYou will be asked for the password you chose when signing up. The link is valid for 24 hours.\n\nIf you did not sign up, ignore this message.`
    `confirm(token, password)`: look up by hash; missing/expired → 404; `verifyPassword(password, row.passwordHash)` false → 401 `wrong_password` (message `Wrong password`); else delete all the user's tokens, set name/passwordHash/confirmedAt, return the updated user.
  - `auth.ts`: zod `confirmBody = { token: string 1..100, password: string 1..200 }`; route `api.post('/auth/confirm', limits.auth, json, …)` regenerates the session, sets `userId`, returns `{ user: publicUser(user) }`. The `confirm` router's `GET /confirm/:token` just `sendFile`s `public/index.html` (pass the path in from `app.ts`, which already knows `publicDir`).
  - `transfers.cleanup()` also deletes `emailTokens` with `expiresAt <= now` (beside the sessions delete).
  - Frontend: `main.js` routes `/confirm/<token>` to `account.showConfirm(token)`. `index.html` adds `#view-confirm` with `#confirm-form` (`#confirm-password`, type password, autocomplete `current-password`, submit "Confirm account") and `#confirm-error`. On success: `app.setUser(user)`, `history.replaceState` to `/account`, `account.show()`. On `invalid_token`: hide the form and show "This link is invalid, expired or already used. Sign in, or sign up again for a new link." `api.js` FRIENDLY gets `invalid_token` with that text.
  - `test/helpers.ts`: add `signIn`; `upload.test.ts` and `download.test.ts` use it instead of their local GET-confirm helpers.
- [ ] **Step 4: Run** `npm test` — expected: all PASS, no stray output.
- [ ] **Step 5: Browser check.** Start the server, sign up, open the mailed link (read it from the server log of the dev mailer), confirm with a wrong then the right password; reload the used link and see the "already used" text.
- [ ] **Step 6: Commit** `git commit -m "fix: confirm accounts with the signup password"`

### Task 2: Finish protected uploads in the background

**Files:**
- Modify: `src/services/transfers.ts`, `src/routes/transfers.ts`, `public/js/upload.js`, `public/js/send.js`, `README.md`, `CLAUDE.md` (chunk flow note)
- Test: `test/upload.test.ts`, `test/download.test.ts`, `test/frontend.test.ts`

**Interfaces:**
- Produces:
  - `type TransferStatus = { status: 'processing' } | ({ status: 'ready' } & ReadyTransfer) | { status: 'failed'; error: { code: string; message: string } }`
  - `transfers.complete(...)`: `Promise<ReadyTransfer | { status: 'processing' }>` — unprotected unchanged; protected returns `{status:'processing'}` after the synchronous chunk checks and live-key claim.
  - `transfers.status(transferId: string, uploadToken: string, baseUrl?: string): TransferStatus` — `404`/`403 bad_token` as `uploadingTransfer`; a `ready` row is answered from the DB; an `uploading` row with no memory state → `failed` with `upload_lost`.
  - Routes: `POST …/complete` answers `202` for `{status:'processing'}`; `GET /api/transfers/:transferId/status` with `X-Upload-Token`.
  - `uploadTransfer(files, opts)` gains `opts.onEncrypting()` (called once when complete answers processing) and `opts.pollMs` (default `2000`); still resolves with a `ReadyTransfer` (no `status` field) or rejects with `ApiError`.
  - Test helper in `test/download.test.ts`/`test/upload.test.ts`: `completeReady(t, c): Promise<ReadyTransfer>` (complete, then poll status every 20 ms until not processing).

- [ ] **Step 1: Write the failing tests** in `test/upload.test.ts` (`describe('background finishing')`):
  - `a protected complete is 202 processing, then status turns ready with the complete data` (key matches `KEY_RE`, `protected: true`, `files` as created; file decrypts to the original).
  - `complete again while processing is 202`.
  - `status with a wrong token is 403 bad_token; unknown id is 404`.
  - `an unprotected complete stays 200 with the ready data` (existing tests keep passing).
  - `a failed finish reports failed and can be retried`: before complete, create a directory at `<storedName>.enc` in the transfer dir; status ends `failed`; remove it; complete again → 202 → ready.
  - `a restart while processing reports upload_lost`: service built on the same db (as the existing restart test) → `status` gives `{status:'failed', error:{code:'upload_lost'}}`.
  - `a ready transfer's status is answered after a restart`: a fresh service returns `ready` with the same key.
  - `a protected fallback keeps the live key and notifies when finished`: a stub `Signaling` recording calls; `claimLiveKey` → true; after ready, `notifyStored(liveKey)` was called once and the key equals the live key; on failure `releaseClaim` was called.
  - `cleanup never removes a transfer that is processing`.
  In `test/frontend.test.ts`: `uploadTransfer polls status after a 202 and tolerates network errors` (fake fetch: complete → 202 processing, status → network error, processing, ready; `onEncrypting` called once; result has no `status` key; sleep injected) and `uploadTransfer rejects with the failed status code` (`upload_lost` → `ApiError` with that code).
- [ ] **Step 2: Run** `node --import tsx --test test/upload.test.ts test/frontend.test.ts` — expected: new tests FAIL.
- [ ] **Step 3: Implement.**
  - `UploadState` gains `finishing?: Promise<void>` and `failure?: HttpError`. Move the body of `complete` after `state.completing = true` into `finalise(row, state, files, opts): Promise<ReadyTransfer>`. For protected uploads `complete` sets `state.finishing = finalise(...).then(store result, record failure)` and returns processing; a call while `state.finishing` is set returns processing; a call after `failure` clears it and starts again. Non-`HttpError` failures are logged and recorded as `HttpError(500, 'internal', 'Internal server error')`. `uploads.delete` happens only on success, as now; `cleanup` keeps skipping states that are `completing`.
  - `status`: ready row → `{ status: 'ready', key, url, expiresAt, protected, files }`; uploading with `failure` → failed; with `completing` → processing; uploading but not completing → `409 not_uploading`.
  - `upload.js`: when complete returns `status === 'processing'`, call `onEncrypting`, then poll `GET /api/transfers/:id/status` every `pollMs`; `isRetryable` errors are ignored until 30 in a row fail; `failed` throws `new ApiError(409, error.code, error.message)`; `ready` returns the object without `status`.
  - `send.js`: `onEncrypting` sets the progress text to "Encrypting on the server..." for plain uploads; the `beforeunload` warning stays on because `tracked` wraps the whole `uploadTransfer`.
  - Existing protected-upload tests in `download.test.ts` use `completeReady`.
- [ ] **Step 4: Run** `npm test` — expected: all PASS.
- [ ] **Step 5: Commit** `git commit -m "fix: encrypt protected uploads in the background"`

### Task 3: Direct transfer protocol: handshake, sinks, safe names

**Files:**
- Create: `public/js/fileName.js`
- Modify: `public/js/direct.js` (protocol comment at the top too)
- Test: `test/frontend.test.ts`, `test/fileName.test.ts`

**Interfaces:**
- Produces (all exported from `public/js/direct.js` unless noted):
  - `safeDisplayName(name: unknown): string` in `public/js/fileName.js`, same rules as `src/lib/fileName.ts`.
  - `MEMORY_LIMIT = 1024 ** 3`.
  - `class RefusedError extends Error { reason: 'too_large' | 'declined' }`.
  - `sendFiles(channel, files, onProgress?, onAccepted?)`: sends `{t:'manifest',count,total}`, waits untimed for `{t:'ready'}` (then calls `onAccepted`) or `{t:'refuse',reason}` (rejects with `RefusedError`); then streams as now.
  - Sink: `{ open(meta: {name,size,mime}): Promise<Writer> }`, `Writer = { write(data: ArrayBuffer): Promise<void>; close(): Promise<object>; abort(): Promise<void> }`. The object `close` returns is merged into what `onFile` receives.
  - `memorySink(limit = MEMORY_LIMIT)`: `close` returns `{ blob }`; rejects with `Error('too_large')` once total written bytes exceed `limit`.
  - `folderSink(dir: FileSystemDirectoryHandle-like)`: picks a free name with `freeName`, writes through `createWritable()`; `close` returns `{ savedAs }`; `abort` aborts the writable and `removeEntry`s the file.
  - `freeName(name: string, taken: (n: string) => Promise<boolean>): Promise<string>`: `a.txt` → `a (2).txt` → `a (3).txt`; no extension → `a (2)`; leading-dot names are already stripped by `safeDisplayName`.
  - `receiveFiles(channel, { choose, onFile, onProgress })`: on the manifest calls `choose({count,total})` → `Promise<Sink | { refuse: 'too_large' | 'declined' }>`; sends `ready` or `refuse` (and rejects with `RefusedError` after refusing); writes are serialised in a promise chain; header names pass through `safeDisplayName`; fails on data before `ready`, on more bytes than the manifest `total`, or on any sink error (aborting the open writer). Default `choose` returns `memorySink()` when `total <= MEMORY_LIMIT`, else `{ refuse: 'too_large' }`.

- [ ] **Step 1: Write the failing tests.**
  - `test/fileName.test.ts`: `browser and server safeDisplayName agree` over: `'a.txt'`, `'../x/y.pdf'`, `'C:\\dir\\f.doc'`, `'invoice‮fdp.exe'`, `'\u0085bad'`, `'...hidden'`, `'   '`, `''`, `'a'.repeat(300)`, `'😀'.repeat(250)`, `'a<b>:"|?*.txt'`, `42`, `null`.
  - `test/frontend.test.ts` (reuse `channelPair`):
    - `the sender waits for ready before sending data` (receiver's `choose` resolves after a 20 ms delay; no binary frame is seen before `ready`; files arrive intact).
    - `a refuse reaches the sender as RefusedError with its reason` (`choose` → `{refuse:'declined'}`; `sendFiles` rejects with `reason === 'declined'`; no binary frame sent).
    - `the default receiver refuses more than 1 GB` (manifest only, `total: 1024 ** 3 + 1` sent by hand → sender side sees `{t:'refuse',reason:'too_large'}`).
    - `the receiver fails when data exceeds the announced total` (hand-crafted frames).
    - `memorySink fails past its limit` (`memorySink(10)`, writes of 6 + 6 bytes).
    - `peer file names are cleaned` (header name `'../evil‮gpj.exe'` → received name equals `safeDisplayName` of it).
    - `folderSink never overwrites and removes a failed file` (in-memory fake directory handle with `getFileHandle(name,{create})`, `removeEntry`, writable `write/close/abort`; existing `a.txt` → saved as `a (2).txt`; second `a.txt` in the same transfer → `a (3).txt`; an aborted file is gone).
    - Update `sendFiles and receiveFiles move files over a data channel` to the new `receiveFiles` signature.
- [ ] **Step 2: Run** `node --import tsx --test test/frontend.test.ts test/fileName.test.ts` — expected: new tests FAIL.
- [ ] **Step 3: Implement** the interfaces above. `fileName.js` is a copy of the server function's rules (keep both in sync; the parity test guards it).
- [ ] **Step 4: Update the one call site** in `public/js/receive.js` to `receiveFiles(channel, { onFile, onProgress })` (default `choose`), so the page keeps working until Task 4. Run `npm test` — expected: all PASS.
- [ ] **Step 5: Commit** `git commit -m "fix: add a ready handshake and receive limits to direct transfers"`

### Task 4: Direct transfer page: folder prompt and refusal

**Files:**
- Modify: `public/js/receive.js`, `public/js/send.js`, `public/index.html`, `public/styles.css` (only if needed), `README.md`

**Interfaces:**
- Consumes: `receiveFiles`, `memorySink`, `folderSink`, `MEMORY_LIMIT`, `RefusedError`, `sendFiles(…, onAccepted)` from Task 3; `checkLimits`, `formatBytes` from `upload.js`.

- [ ] **Step 1: Receiver (`receive.js`, `index.html`).** `choose({count,total})`: `total <= MEMORY_LIMIT` → `memorySink()`. Otherwise, without `window.showDirectoryPicker` → `{refuse:'too_large'}` and show "These files total <size>, more than this browser can receive directly. The sender can upload them instead." With it → show `#direct-folder` ("These files total <size>. Choose a folder to save them in; nothing there is overwritten.") with `#btn-direct-folder` ("Choose folder") and `#btn-direct-decline` ("Decline"). The folder button calls `showDirectoryPicker({ mode: 'readwrite' })` inside the click; an `AbortError` leaves the prompt up; decline → `{refuse:'declined'}`. Saved-to-folder rows show "Saved as <savedAs>" instead of a link. After a refusal the receiver closes only the peer, keeps the signaling socket, shows "Waiting for the sender to upload the files instead...", and still handles `switch-to-download`, `peer-left`, `expired`. A `peer-left` while the folder prompt is up hides the prompt.
- [ ] **Step 2: Sender (`send.js`).** Status "Waiting for the receiver to accept..." from channel open until `onAccepted`, then "Sending...". On `RefusedError`: drop the peer, phase `refused`, show the fallback panel with "The receiver's browser cannot take files this large directly." (`too_large`) or "The receiver declined to save the files to a folder." (`declined`); if `checkLimits(files, app.config)` reports a problem, append " They cannot be uploaded either: <problem>" and hide "Upload instead" and "Keep trying". `peer-left` in phase `refused` keeps the panel. The 15 s connect timer stays cleared at channel open.
- [ ] **Step 3: Run** `npm test` — expected: all PASS.
- [ ] **Step 4: Browser check** (Playwright with `/usr/bin/google-chrome`, two pages): (a) two small files go direct, names shown cleaned; (b) a 1.1 GB generated `File` with `showDirectoryPicker` stubbed via `addInitScript` to return `navigator.storage.getDirectory()` → saved to that folder, a second run saves `name (2)`; (c) the same with the stub removed and `MAX_FILE_MB`/`MAX_TRANSFER_MB` set to 2048 → sender sees the too-large message and "Upload instead", which uploads and switches the receiver to the stored download. Expected: all three pass, no console errors.
- [ ] **Step 5: Commit** `git commit -m "fix: save large direct transfers to a folder or refuse them"`
