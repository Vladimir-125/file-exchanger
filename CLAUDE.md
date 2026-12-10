# CLAUDE.md

Guidance for Claude Code when working in this repository.

## What this is

File Exchanger: a self-hosted, ad-free file-sharing app. Send files with a short key, link or QR code, either direct (WebRTC) or stored on the server for a limited time. Optional password protection for signed-in users. No CDN scripts, trackers or analytics: everything is served from `public/`.

## Stack

Node 22, ESM, TypeScript `strict`, run with `tsx` (no build step; the local Node has no built-in TS support). Imports use explicit `.ts` extensions. Express 5, SQLite via `better-sqlite3` + Drizzle ORM, `ws`, `zod`, `express-rate-limit`, `archiver`, `nodemailer`. Plain HTML/JS frontend in `public/`.

## Commands

- `npm start`: run the server (`tsx src/server.ts`)
- `npm run dev`: same with `tsx watch`
- `npm test`: `tsc --noEmit`, then `node --import tsx --test 'test/**/*.test.ts'`. Must be green and output must stay clean.
- `npm run db:generate`: run after every change to `src/db/schema.ts`; commit the generated files in `drizzle/`. Migrations are applied automatically on start.
- Docker: `docker compose up -d --build` (single `app` service, SQLite in the `data` volume at `/data`).

## Layout

`src/server.ts` (entry), `src/app.ts` (`createApp(deps)`), `src/config.ts` (`loadConfig(env)`; all env vars with defaults live here and in `.env.example`), `src/errors.ts`, `src/routes/`, `src/services/`, `src/realtime/signaling.ts`, `src/middleware/`, `src/db/`, `src/lib/`, `drizzle/`, `public/`, `test/`.

API errors are always JSON `{ "error": { "code", "message" } }`.

## Architecture notes

- **One key space.** Live (direct) keys and stored-transfer keys come from the same alphabet (`23456789ABCDEFGHJKMNPQRSTUVWXYZ`, length `KEY_LENGTH`, case-insensitive input) and are generated so they never collide. `signaling` asks `transfers.hasReadyKey` to avoid stored keys; a join on a stored key answers `not-live`.
- **Upload token vs key.** Creating a transfer returns `transferId` and a secret `uploadToken` (only its sha256 is stored), sent as `X-Upload-Token` on chunk PUTs and `complete`. The public `key` is created at `complete` (or is the live key, when a fallback upload keeps it) and only grants downloading. Never use one in place of the other.
- **Chunk flow.** `POST /api/transfers` (file list, optional password) then `PUT /api/transfers/:id/files/:fileId/chunks/:index` per chunk (raw body streamed to disk, no body parser) then `POST /api/transfers/:id/complete`. Chunk size is `CHUNK_MB` (max 95, under Cloudflare's 100 MB request limit). Per-upload state (received chunks, password) is in memory; a restart mid-upload gives `409 upload_lost` on every chunk and `complete`, protected or not (no resuming). A protected `complete` checks the chunks, then answers `202 {status:'processing'}` and encrypts in the background (`state.finishing`); `GET /api/transfers/:id/status` (`X-Upload-Token`, no rate limit) reports `processing`, `ready` (same data as complete, read from the DB, so it survives a restart) or `failed` (a restart while processing gives `upload_lost`); after `failed`, `complete` can be retried. Unprotected uploads still finish in the request (`200`). Abandoned uploads are discarded `UPLOAD_ABANDON_MINUTES` after their last successfully written chunk (failed PUTs do not refresh it). Each upload state remembers its creator's IP (`ipKeyGenerator`, IPv6 by /56); one IP may reserve at most `MAX_TRANSFER_MB` in unfinished uploads, else `429 too_many_uploads`.
- **Passwords and encryption.** Hashes are `scrypt$<saltHex>$<hashHex>`. A transfer password is never stored; files are encrypted with AES-256-GCM using a key derived from it. `POST /api/transfers/:key/unlock` returns a stateless grant token (sealed with `APP_SECRET`, carries the file key, 15 min, bound to the transfer), passed as `?grant=` on file and zip downloads. Without `APP_SECRET`, grants and sessions reset on restart.
- **Downloads.** Always attachments, `nosniff`, `no-store`. `HEAD` runs the same checks and sends the headers without opening or decrypting anything (`fileInfo`, `checkAccess`). Streams are destroyed, not ended, on error so a broken download never looks complete. Zip is a stored (uncompressed) archive built entry by entry in `services/downloads.ts`.
- **Signaling (`/ws`).** JSON messages. Sender sends `host`, gets `hosted` with `key`, `liveToken`, `iceServers`. Receiver sends `join` with a key and gets `joined` (or `not-found`, `not-live`, `busy`). The hub then relays `signal` messages verbatim and sends `peer-joined`, `peer-left`, `expired`, `switch-to-download`. It holds no file data. A room lives as long as its sender's socket. The sender can fall back to upload by passing `liveKey` + `liveToken` to `complete`, which claims the room and tells the receiver to switch to download.
- **Direct data channel** (`public/js/direct.js`, protocol comment at its top). Sender sends `manifest` (count, total) and waits for `ready` or `refuse` (`too_large` / `declined`) before any file data. The receiver keeps up to `MEMORY_LIMIT` (1 GiB) in memory; above that it asks for a folder (`showDirectoryPicker`, streamed through `folderSink`, never overwriting) or refuses. Credit flow control: the receiver sends `credit` for every 8 MiB its sink has written and the sender pauses while more than 32 MiB are uncredited, so a slow disk never piles data up in memory. The receiver fails on data before `ready` or beyond the manifest total; sink failures reject as `SaveError`.
- **Account confirmation.** `GET /confirm/:token` only serves `index.html` and changes nothing (mail scanners open links). The page posts `{token, password}` to `POST /api/auth/confirm`, which checks the password against the hash stored with the token, then signs in. Signing up again does not revoke older tokens; `transfers.cleanup()` deletes expired ones.
- **Rate limits.** `WINDOWS` in `src/middleware/rateLimits.ts` (`auth`, `lookup`, `miss`, `upload`, `ws`). `miss` counts only failed requests on key routes; the hub keeps its own counter with the same limit for `not-found` joins (`not-live` is a hit and is free). The hub keys its windows with `ipKeyGenerator` like the HTTP limiters, so IPv6 counts per /56. Per-IP limits need `TRUST_PROXY` behind a proxy.
- **Installable app (`public/sw.js`, `public/js/pwa.js`, `public/manifest.webmanifest`).** The service worker precaches the app shell (`SHELL`: page, styles, favicon, manifest, icons, `vendor/qrcode.min.js`, every module `main.js` imports) in one cache, `fx-shell-<VERSION>`. Navigations are network-first and fall back to the cached `index.html` only when the network fails; shell files are cache-first. It never answers `/api/*` (so file and zip downloads stream straight from the network), `/ws`, other origins, non-GET requests (except the share target), `HEAD` or anything with a `Range` header. `VERSION` is a hash of the shell files checked by `test/pwa.test.ts`: after changing any shell file, set it to the value the failing test prints. A new `sw.js` (served `Cache-Control: no-cache`) installs, `skipWaiting` + `clients.claim` let it take over at once, old caches are deleted on activate, and open pages get a "new version, Reload" notice. While a worker is active locally, edited JS/CSS is served from its cache until `VERSION` changes (or use the browser's "update on reload"). When `/api/config` cannot be reached, `main.js` starts on the last config saved in `localStorage` (signed out, offline notice, retries every 5 s); a network failure reads "You seem to be offline". Share target: Android POSTs multipart `files` to `/share-target`; the worker stores them in IndexedDB (`fx-share`) and answers `303 /?shared=1`; `main.js` takes them out of the store and passes them to `send.addFiles` (the picker's path). Without a worker the POST reaches Express, which answers `303 /`. CSP lists `manifest-src 'self'` and `worker-src 'self'`.
- **Config in production.** `BASE_URL` (otherwise share and email links come from the `Host` header, never `X-Forwarded-Host`; `loadConfig` throws when `TRUST_PROXY` is set without it), `TRUST_PROXY`, `COOKIE_SECURE`, `APP_SECRET`. Tests that set `TRUST_PROXY` must also pass a `BASE_URL`.

## Testing

- `test/helpers.ts` exports `makeTestApp()`: a real app on a temp data dir and random port, with injectable `now`, config env and rate limits. Use it for new tests. It also exports `completeReady()` (complete, then poll status, bounded) and `quietly()` (captures `console.error` for tests that expect a logged failure, so the output stays clean).
- `public/js/upload.js`, `public/js/direct.js` and `public/js/fileName.js` are pure modules and are imported by the Node tests. Keep them DOM-free (no `document`, `window`, `localStorage` at import or in their logic).
- `test/pwa.test.ts`: manifest, icons (PNG sizes), `sw.js` headers, the share-target fallback, CSP, and the `SHELL` list and `VERSION` hash of `sw.js`. `test/e2e/pwa.e2e.ts` covers registration, offline start, downloads bypassing the worker, the share target and the Install button (a synthetic `beforeinstallprompt`).
- No file under `public/` may mention other products (checked in `test/frontend.test.ts`).
- `npm run test:e2e`: browser tests in `test/e2e/*.e2e.ts` (node:test + `playwright-core`, headless system Chrome from `CHROME_PATH`, default `/usr/bin/google-chrome`; skipped with one message when it is missing). Not part of `npm test`. `test/e2e/harness.ts` gives each file a `makeTestApp()` server with small limits and each test fresh browser contexts, and fails a test on any uncaught page error. Element ids in `public/index.html` are the contract the tests use. Wait on selectors, never on fixed sleeps.

## Conventions

- Never describe the project as an alternative to, or compare it with, another product.
- Commit messages: single line, lowercase prefix `add:`, `update:`, `fix:`, `delete:` or `docs:`.
