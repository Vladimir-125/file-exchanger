# Known gaps from PR #11 — design

Date: 2026-12-01
Branch: `fix-known-gaps` (from `main`)
Size: small change (four fixes). Amends
`2026-11-24-file-exchanger-rewrite-design.md` where they differ.

## Intent

Close the four gaps listed as known when the rewrite was merged, so the public server
is safe against them.

## Goals

- Email link scanners cannot use up a confirmation link.
- An account created by someone else cannot be activated by the mailbox owner.
- Large protected uploads finish behind Cloudflare's 100 s request limit.
- A direct receiver does not run out of memory or trust peer-supplied file names.

## Non-goals

- Password reset, resuming uploads after a reload, per-chunk encryption.
- Counting the temporary extra disk space used during encryption.
- Desktop app.

## Constraints

- No build step, no CDN, no new runtime dependency.
- No wording that compares the project with another product.

## Approaches (large direct transfers)

| Option | Large files | Trade-off |
| --- | --- | --- |
| **A. Save to disk where possible, otherwise cap at 1 GB** (chosen by Vladimir) | Any size in desktop Chrome and Edge | Two ways of receiving to maintain |
| B. Cap at 1 GB everywhere | Refused, upload instead | Simplest; loses large direct transfers |
| C. Stream through a service worker | Any size in most browsers | Most complex, hardest to test |

## Design

### 1. Confirming an account

- `GET /confirm/:token` changes nothing; it serves the page, which shows a password field.
- `POST /api/auth/confirm` `{ token, password }` (auth rate limit):
  - unknown or expired token: `404 invalid_token`;
  - password not matching the one stored with that token: `401 wrong_password`, the
    link stays usable;
  - match: apply that token's name and password, confirm, delete all of the user's
    tokens, start a new session, return `{ user }`.
- Signing up again for an unconfirmed email no longer deletes older links (otherwise a
  stranger could cancel the owner's link). Each link only accepts its own password.
  Expired tokens are removed by the cleanup timer.
- The email adds: if you did not sign up, ignore this message.

### 2. Finishing protected uploads

- `complete` checks the chunks as now. Unprotected uploads finish in the request (`200`),
  as now. Protected uploads answer `202 { status: "processing" }` and encrypt in the
  background.
- `GET /api/transfers/:transferId/status` with `X-Upload-Token` returns `processing`,
  `ready` (with the same data `complete` returns), or `failed` (with an error code).
  A finished transfer is answered from the database, so it survives a restart.
- Calling `complete` again while processing returns `202`. After `failed`, `complete`
  can be retried. A restart during processing gives `upload_lost`, as now.
- The page polls about every 2 s, shows that it is encrypting, keeps the leave-page
  warning, and tolerates temporary network errors.
- A fallback upload from a direct transfer keeps its live key; the receiver is told to
  switch when encryption finishes. The sender keeps its socket open until then.

### 3. Direct receiver

- Peer-supplied names are cleaned with the same rules as uploaded names. A test checks
  that the browser and server functions give the same results.
- After the sender announces the file list, it waits for the receiver to answer `ready`
  or `refuse` before sending any data.
- Total up to 1 GB (1024³ bytes): received in memory as now, no prompt.
- Over 1 GB, browser can write to a folder (`showDirectoryPicker`): the receiver is
  asked to choose a folder, and files are written straight to disk. Existing files are
  never overwritten (` (2)` suffix). A failed file is removed.
- Over 1 GB, no folder support, or the receiver declines: the receiver sends `refuse`;
  the sender sees why and is offered "Upload instead". If a file is over the upload
  limit, the message says it cannot be uploaded either.
- The receiver enforces the limit on bytes actually received, not only on the
  announced total.
- The 15 s connect timeout still ends when the connection opens; choosing a folder is
  not timed.

## Calls made by Claude (check these)

- The folder prompt appears only above 1 GB, so small transfers need no extra step.
- Only protected uploads finish in the background.
- Older confirmation links stay valid until one is used or they expire.
- The 1 GB limit is a fixed value, not a server setting.

## Left to the builder

Page layout and wording, polling details, module boundaries.
