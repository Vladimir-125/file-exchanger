# File Exchanger

A small self-hosted, ad-free service for sending files. No trackers, no analytics, no third-party scripts: everything the page needs is served from this app.

- **Send with a key, link or QR code.** Pick files, get a short key (6 characters by default), a link and a QR code. The receiver types the key or opens the link.
- **Direct transfer.** The sender can keep the page open and the file goes straight to the receiver over WebRTC, without being stored on the server. If a direct connection fails or takes longer than 15 seconds after the receiver joins, the sender is offered an "Upload instead" button that stores the file for download.
  Up to 1 GB is received in memory. Larger direct transfers need a browser that can save to a folder you choose (the File System Access API, for example Chrome and Edge on desktop): the receiver picks the folder, nothing there is overwritten (a taken name becomes `name (2)`), and the receiver can decline. A browser without it, or a declined transfer, refuses the files and the sender is offered "Upload instead" (when the files fit the upload limits).
- **Stored transfers.** Uploaded files are kept for 24 hours by default and then removed.
- **Protected files.** Signed-in users can add a password to a transfer. Files are then encrypted at rest (AES-256-GCM, key derived from the password with scrypt) and the password is never stored. The receiver enters the password to download.
- **Accounts.** Sign-up with email confirmation: the mailed link opens a page where you enter your password to confirm. An account lists and deletes its own transfers and can set passwords. Sending and receiving without an account is possible.

Stack: Node 22, TypeScript (run with `tsx`), Express 5, SQLite (`better-sqlite3` + Drizzle ORM), `ws` for WebSocket signaling, plain HTML/JS frontend.

## Quick start (Docker)

```
cp .env.example .env     # optional, see Configuration
docker compose up -d --build --wait
```

`--wait` returns once the container reports healthy. The health check asks `/api/config` every 10 seconds; it only reports a status, which `--wait` and `docker ps` show. Docker does not restart a container for being unhealthy. The container restarts always when its process exits: after a crash, after a Docker restart and after a reboot of the host, as long as the Docker service starts at boot (`sudo systemctl enable docker` on most Linux systems).

The app listens on http://localhost:3000 (change the host port with `APP_PORT`, not `PORT`: inside the container the app always listens on 3000). The port is published on `127.0.0.1` only, so it is not reachable from other machines; see [Running behind a reverse proxy or tunnel](#running-behind-a-reverse-proxy-or-tunnel). The database and uploaded files live in the `data` volume, mounted at `/data` in the container. There is no separate database service.

For anything public, set `APP_SECRET` (`openssl rand -hex 32`) and `BASE_URL` in `.env`, see the next sections.

Docker Compose names the project after the folder, and the volume after the project (`<project>_data`). To fix the name, for example so that a deployment folder can be renamed, set `COMPOSE_PROJECT_NAME` in `.env` (`COMPOSE_PROJECT_NAME=file-exchanger`). Changing the project name, or moving to a folder with another name, switches to a different, empty volume: the files and accounts stay in the old one.

To run a second copy on the same host (for testing), give it its own project name and port, and remove it when done: `APP_PORT=3490 docker compose -p fx-test up -d --build --wait`, then `docker compose -p fx-test down -v`.

### Updating

```
git pull && docker compose up -d --build --wait
```

This rebuilds the image and replaces the container; the `data` volume, and with it every stored file and account, is kept.

**Warning:** `docker compose down -v` deletes the `data` volume, that is every stored file and every account. `docker compose down` (without `-v`) only removes the container.

## Local development

Requires Node.js 22 (see `.nvmrc`).

```
npm install
cp .env.example .env
npm run dev              # tsx watch, http://localhost:3000
```

`npm start` runs the server once without watching. Data goes to `./data` by default.

If `SMTP_URL` is not set, email is disabled and sign-up confirmation links are printed to the server console.

## Install as an app

The page can be installed as an app (it ships a web app manifest, icons and a service worker). Browsers only offer this over HTTPS (or on `localhost`), so set it up behind TLS, see [Running behind a reverse proxy or tunnel](#running-behind-a-reverse-proxy-or-tunnel).

- **Android and desktop Chrome or Edge:** use the **Install app** button at the bottom of the page (it appears only when the browser offers installing) or the browser menu.
- **iPhone and iPad:** Safari, Share, **Add to Home Screen**.

Once installed, the app opens without a connection (sending and receiving still need one), and on Android it shows up in the share sheet: files shared to File Exchanger land in the Send list, ready to upload or send directly. Downloads and the API are never cached.

## Configuration

All settings are environment variables, read from the process environment or a `.env` file (see [.env.example](.env.example)). Sizes in MB are 2^20 bytes.

| Variable | Default | Purpose |
| --- | --- | --- |
| `PORT` | `3000` | HTTP port (without Docker; with Docker use `APP_PORT`, `PORT` is pinned to 3000) |
| `DATA_DIR` | `./data` (`/data` in Docker) | SQLite database and stored files |
| `BASE_URL` | empty | Public URL used in share links and emails, e.g. `https://files.example.com`. Empty: built from the request `Host` header (local use only); required when `TRUST_PROXY` is set |
| `APP_SECRET` | empty | 64 hex characters (`openssl rand -hex 32`). Signs sessions and download grants. Empty: random per start, so sessions and grants reset on restart |
| `TRUST_PROXY` | empty (off) | Proxy hops to trust: `true` or a number (one hop is `1`), or an address list such as `loopback`. Needs `BASE_URL` |
| `COOKIE_SECURE` | `false` | Set to `true` when served over HTTPS |
| `TRANSFER_TTL_HOURS` | `24` | Hours a stored transfer stays downloadable |
| `LIVE_KEY_TTL_MINUTES` | `10` | Minutes a direct-transfer key waits for a receiver |
| `KEY_LENGTH` | `6` | Length of share keys (5 to 12) |
| `MAX_FILE_MB` | `2000` | Largest single file |
| `MAX_FILES_PER_TRANSFER` | `20` | Files in one transfer |
| `MAX_TRANSFER_MB` | `4000` | Total size of one transfer |
| `STORAGE_CAP_GB` | `50` | Disk budget for stored transfers; new uploads are refused beyond it |
| `CHUNK_MB` | `50` | Upload chunk size, at most 95 |
| `UPLOAD_ABANDON_MINUTES` | `60` | Minutes before an unfinished upload is discarded |
| `SMTP_URL` | empty | SMTP connection URL, e.g. `smtps://user:pass@smtp.example.com`. Empty: email disabled |
| `MAIL_FROM` | `File Exchanger <no-reply@localhost>` | From header of outgoing mail |
| `STUN_URLS` | unset: `stun:stun.l.google.com:19302` | Comma-separated STUN servers for direct transfers. Set but empty (`STUN_URLS=`): no STUN server |
| `TURN_URL` | empty | Optional TURN relay for direct transfers |
| `TURN_USERNAME` | empty | TURN username |
| `TURN_CREDENTIAL` | empty | TURN credential |

### Chunked upload

Browsers upload each file in chunks of `CHUNK_MB` (default 50, at most 95), one request per chunk. This keeps every request below the 100 MB body limit of tunnels and proxies such as Cloudflare, so large files go through. Chunks are written straight to disk, and the server assembles nothing in memory. Which chunks have arrived is only tracked in memory: if the server restarts during an upload, that upload answers `409 upload_lost` and has to be started again. A password-protected upload is encrypted after its last chunk, which can take longer than a proxy lets one request run (Cloudflare stops at 100 s), so that happens in the background: `complete` answers `202 {"status":"processing"}` and the page polls `GET /api/transfers/:id/status` (with the upload token) until it reports `ready` or `failed`.

### ICE servers (direct transfers)

Direct transfers use WebRTC. By default the only ICE server is the public STUN server `stun:stun.l.google.com:19302`. `STUN_URLS` replaces it with your own comma-separated list, and `STUN_URLS=` (set, but empty) uses no STUN server at all, which limits direct transfers to peers that can reach each other without address discovery (for example on the same network). Add a TURN relay with `TURN_URL`, `TURN_USERNAME` and `TURN_CREDENTIAL`; it is offered in addition to STUN. Without TURN, some networks (for example behind symmetric NAT) cannot connect directly, and the sender has to use "Upload instead".

The ICE servers, TURN username and credential included, are sent to every visitor (`/api/config` and the signaling messages), because browsers need them to connect. Anyone can read a static TURN credential there and relay their own traffic through your server. Prefer time-limited TURN credentials (for example coturn's `use-auth-secret` REST scheme, issued per session by a separate service) or a TURN server restricted by quota and allowed peer addresses.

## Running behind a reverse proxy or tunnel

Behind nginx, Caddy, cloudflared or similar:

- `BASE_URL=https://files.example.com`. Required in production: without it, share URLs and email links are built from the request `Host` header, which a client controls. With `TRUST_PROXY` set the server refuses to start without `BASE_URL`, and links are never built from `X-Forwarded-Host`.
- `TRUST_PROXY=1` when exactly one proxy (cloudflared, a single reverse proxy) sits in front, so the per-IP rate limits see real client IPs instead of the proxy's. Leave it empty when the app is exposed directly, otherwise clients can spoof their IP with `X-Forwarded-For`.
- `COOKIE_SECURE=true` once the site is served over HTTPS.
- `APP_SECRET` set, so sessions survive restarts.
- The proxy must pass WebSocket upgrades on `/ws` and allow request bodies of at least `CHUNK_MB`.
- The proxy must be the only way to reach the app. Point cloudflared (or nginx) at `http://127.0.0.1:3000`, as published by `docker-compose.yml`, or run it in the same Docker network and use `http://app:3000`. Do not publish the port on all interfaces (`"3000:3000"`): Docker's published ports bypass firewalls such as ufw, and with `TRUST_PROXY` set anyone reaching the port directly can send their own `X-Forwarded-For` and get a fresh rate-limit budget on every request.

### Rate limits

Limits are per client IP and fixed in the code:

| Limiter | Limit | What it covers |
| --- | --- | --- |
| `auth` | 20 per 15 min | sign-up and login |
| `lookup` | 60 per minute | transfer lookups and unlock attempts |
| `miss` | 30 failed requests per 15 min | any route taking a transfer key; stops key guessing. WebSocket joins on unknown keys have their own counter with the same limit (a join on a stored key does not count) |
| `upload` | 30 per hour | creating transfers |
| `ws` | 30 per hour | hosting direct transfers over WebSocket |

IPv6 clients are counted by `/56` prefix, so rotating addresses inside one prefix shares a single budget.

Unfinished uploads reserve their declared size against `STORAGE_CAP_GB`. One client IP can have at most `MAX_TRANSFER_MB` reserved in unfinished uploads at a time; creating another transfer beyond that answers `429 too_many_uploads`. An unfinished upload is discarded `UPLOAD_ABANDON_MINUTES` after its last successfully written chunk (failed chunk requests do not count), and in any case `TRANSFER_TTL_HOURS` after it was created.

## Tests

```
npm test
```

Runs `tsc --noEmit`, then the Node test runner over `test/**/*.test.ts`.

## Project layout

```
src/server.ts            entry: config, database, signaling, cleanup timer, graceful shutdown
src/app.ts               Express app: sessions, API routers, static files
src/config.ts            environment parsing
src/routes/              auth, me, config, transfers (upload, download)
src/services/            transfers, downloads (file and zip streams), users, mailer
src/realtime/signaling.ts WebSocket hub pairing sender and receiver
src/middleware/          rate limits, auth guard
src/db/                  Drizzle schema, SQLite client, session store
src/lib/                 keys, crypto, file names
drizzle/                 generated SQL migrations
public/                  static frontend (no build step)
test/                    tests; test/helpers.ts has makeTestApp()
```

## License

Apache-2.0, see [LICENSE](LICENSE).
