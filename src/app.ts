import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';
import session from 'express-session';
import type { Config } from './config.ts';
import type { Db } from './db/client.ts';
import { DrizzleSessionStore } from './db/sessionStore.ts';
import { errorMiddleware } from './errors.ts';
import { createRateLimits, type RateLimits } from './middleware/rateLimits.ts';
import { authRouters } from './routes/auth.ts';
import { configRouter } from './routes/config.ts';
import { meRouter } from './routes/me.ts';
import { transfersRouter } from './routes/transfers.ts';
import type { Mailer } from './services/mailer.ts';
import type { TransferService } from './services/transfers.ts';

export type Deps = { config: Config; db: Db; mailer: Mailer; now: () => number; transfers: TransferService };

const publicDir = fileURLToPath(new URL('../public', import.meta.url));
const swFile = path.join(publicDir, 'sw.js');
// a pattern, not '/:key': nothing is decoded, so a malformed escape is a plain 404 like any other non-key path
const KEY_PATH = /^\/[A-Za-z0-9-]{4,16}\/?$/;

/**
 * Everything comes from this origin. QR codes are data: images, received direct files blob: URLs.
 * ws:/wss: are listed because not every browser lets 'self' cover a same-origin WebSocket.
 * manifest-src and worker-src repeat default-src on purpose: the app manifest and the service worker are part of the app.
 */
const CSP = [
  "default-src 'self'",
  "img-src 'self' data: blob:",
  "connect-src 'self' ws: wss:",
  "manifest-src 'self'",
  "worker-src 'self'",
  "frame-ancestors 'none'",
  "base-uri 'none'",
  "form-action 'self'",
  "object-src 'none'",
].join('; ');

const securityHeaders: express.RequestHandler = (_req, res, next) => {
  res.set({ 'Content-Security-Policy': CSP, 'Referrer-Policy': 'no-referrer', 'X-Content-Type-Options': 'nosniff' });
  next();
};

export function createApp(deps: Deps, limits: RateLimits = createRateLimits()): express.Express {
  const { config } = deps;
  const app = express();
  app.set('trust proxy', config.trustProxy);
  app.disable('x-powered-by');
  app.use(securityHeaders);

  app.use(
    session({
      name: 'fx_sid',
      secret: config.appSecret.toString('hex'),
      store: new DrizzleSessionStore(deps.db, deps.now),
      resave: false,
      saveUninitialized: false,
      cookie: { httpOnly: true, sameSite: 'lax', secure: config.cookieSecure, maxAge: 7 * 24 * 3600_000 },
    }),
  );

  // JSON parsing is applied per route (not globally) so routers can take raw bodies.
  // To add a router: one more entry in `api`.
  const auth = authRouters(deps, limits, publicDir);
  const api = [configRouter(deps), auth.api, meRouter(deps), transfersRouter(deps, limits)];
  app.use('/api', ...api);
  app.use('/api', (_req, res) => {
    res.status(404).json({ error: { code: 'not_found', message: 'Not found' } });
  });
  app.use(auth.confirm);

  // Android share target: the service worker answers this POST itself. Without one (not installed yet, or the
  // browser skipped it) the request lands here; the shared files are dropped and the app opens. The body is
  // never read: once the answer is out the connection is cut, so a large or endless upload costs nothing.
  app.post(
    '/share-target',
    (req, res, next) => {
      res.set('Connection', 'close');
      res.on('finish', () => req.socket.destroy());
      next();
    },
    limits.lookup,
    (_req, res) => res.redirect(303, '/'),
  );

  app.use(
    express.static(publicDir, {
      setHeaders(res, file) {
        // the browser must look for a new worker on every check, so a deploy reaches everyone
        if (file === swFile) res.setHeader('Cache-Control', 'no-cache');
      },
    }),
  );
  app.get(KEY_PATH, (_req, res) => {
    // root, not an absolute path: only the file name is checked for dot segments, so the app runs from any folder
    res.sendFile('index.html', { root: publicDir });
  });

  app.use(errorMiddleware);
  return app;
}
