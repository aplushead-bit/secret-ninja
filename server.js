'use strict';
const http = require('node:http');
const crypto = require('node:crypto');
const fs = require('node:fs/promises');
const path = require('node:path');
const { gzipSync } = require('node:zlib');
const { applyAction, view } = require('./game');
const { PostgresStore, MemoryStore } = require('./store');
const RELEASE = '2.0.0';
const MAX_BODY = 16 * 1024;
const STATIC = new Map([
  ['/', ['index.html', 'text/html; charset=utf-8']],
  ['/index.html', ['index.html', 'text/html; charset=utf-8']],
  ['/app.js', ['app.js', 'text/javascript; charset=utf-8']],
  ['/styles.css', ['styles.css', 'text/css; charset=utf-8']],
  ['/icon.svg', ['icon.svg', 'image/svg+xml']],
  ['/favicon.ico', ['icon.svg', 'image/svg+xml']],
]);
class HttpError extends Error {
  constructor(message, statusCode = 400, code = 'INVALID_REQUEST') {
    super(message); this.statusCode = statusCode; this.code = code;
  }
}
function sameSecret(actual, expected) {
  if (typeof actual !== 'string' || typeof expected !== 'string' || !expected) return false;
  return crypto.timingSafeEqual(
    crypto.createHash('sha256').update(actual).digest(),
    crypto.createHash('sha256').update(expected).digest()
  );
}
// Allow 150 guests to share party Wi-Fi; stricter budgets only for failed login.
class RateLimiter {
  constructor() { this.buckets = new Map(); this.nextSweep = 0; }
  take(key, limit, period) {
    const now = Date.now();
    if (now >= this.nextSweep) {
      for (const [k, v] of this.buckets) if (v.until <= now) this.buckets.delete(k);
      this.nextSweep = now + 60000;
    }
    let b = this.buckets.get(key);
    if (!b || b.until <= now) { b = { count: 0, until: now + period }; this.buckets.set(key, b); }
    if (++b.count > limit) throw new HttpError('Too many attempts. Please wait a minute and try again.', 429, 'RATE_LIMIT');
  }
}
function securityHeaders(res) {
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
  res.setHeader('Content-Security-Policy', "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; font-src 'self'; connect-src 'self'; object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'");
  res.setHeader('X-Robots-Tag', 'noindex, nofollow');
}
function json(res, data, status = 200) {
  if (res.destroyed || res.writableEnded) return;
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  send(res, Buffer.from(JSON.stringify(data)));
}
function send(res, buffer) {
  res.setHeader('Vary', 'Accept-Encoding');
  if (buffer.length > 1024 && /(?:^|,)\s*gzip\s*(?:,|;|$)/i.test(res.req?.headers['accept-encoding'] || '')) {
    buffer = gzipSync(buffer, { level: 4 });
    res.setHeader('Content-Encoding', 'gzip');
  }
  res.setHeader('Content-Length', buffer.length);
  res.end(res.req?.method === 'HEAD' ? undefined : buffer);
}
async function parseBody(req) {
  if (!/^application\/json(?:\s*;|\s*$)/i.test(req.headers['content-type'] || ''))
    throw new HttpError('Please refresh the page and try again.', 415, 'CONTENT_TYPE');
  if (Number(req.headers['content-length']) > MAX_BODY) throw new HttpError('This request is too large.', 413, 'BODY_TOO_LARGE');
  let bytes = 0;
  const chunks = [];
  for await (const chunk of req) {
    bytes += chunk.length;
    if (bytes > MAX_BODY) throw new HttpError('This request is too large.', 413, 'BODY_TOO_LARGE');
    chunks.push(chunk);
  }
  let body;
  try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')); }
  catch { throw new HttpError('The request could not be read. Please try again.', 400, 'INVALID_JSON'); }
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw new HttpError('Invalid request. Please refresh the page.');
  for (const key of ['action', 'token', 'pin', 'requestId', 'gameId', 'assignmentVersion', 'id', 'name', 'recoveryCode', 'confirm']) {
    if (body[key] !== undefined && (typeof body[key] !== 'string' || body[key].length > 512))
      throw new HttpError('Invalid request. Please refresh the page.', 400, 'INVALID_FIELD');
  }
  return body;
}
function createServer({ store, hostPin, rateLimit = true, publicDir = path.join(__dirname, 'public'), logger = console } = {}) {
  if (!store) throw new Error('A game store is required.');
  const limiter = new RateLimiter();
  const assets = new Map();
  const server = http.createServer(async (req, res) => {
    securityHeaders(res);
    try {
      const url = new URL(req.url, 'http://localhost');
      if (req.method === 'GET' || req.method === 'HEAD') {
        if (url.pathname === '/health') {
          await store.ping();
          return json(res, { ok: true, release: RELEASE });
        }
        const asset = STATIC.get(url.pathname);
        if (!asset) return json(res, { error: 'Page not found.', code: 'NOT_FOUND' }, 404);
        if (!assets.has(asset[0])) assets.set(asset[0], await fs.readFile(path.join(publicDir, asset[0])));
        res.setHeader('Content-Type', asset[1]);
        return send(res, assets.get(asset[0]));
      }
      if (url.pathname !== '/api') return json(res, { error: 'Page not found.', code: 'NOT_FOUND' }, 404);
      if (req.method !== 'POST') {
        res.setHeader('Allow', 'POST');
        return json(res, { error: 'Use the game controls to perform this action.', code: 'METHOD_NOT_ALLOWED' }, 405);
      }
      // No cookies: tokens/PINs travel only in explicitly authorized JSON requests.
      if (req.headers['sec-fetch-site'] === 'cross-site') throw new HttpError('Open the game directly to continue.', 403, 'ORIGIN');
      if (req.headers.origin) {
        let origin;
        try { origin = new URL(req.headers.origin); } catch { throw new HttpError('Invalid request origin.', 403, 'ORIGIN'); }
        if (origin.host !== req.headers.host || !['http:', 'https:'].includes(origin.protocol))
          throw new HttpError('Open the game directly to continue.', 403, 'ORIGIN');
      }
      const body = await parseBody(req);
      const ip = String(req.headers['cf-connecting-ip'] || req.headers['x-forwarded-for'] || req.socket.remoteAddress || 'unknown').split(',')[0].trim();
      const host = sameSecret(body.pin, hostPin);
      if (rateLimit) {
        limiter.take('traffic:' + ip, 6000, 60000);
        if (body.pin && !host) {
          limiter.take('host-global', 40, 60000);
          limiter.take('host:' + ip, 12, 60000);
        }
        if (body.action === 'recover') {
          limiter.take('recover-global', 240, 60000);
          limiter.take('recover:' + ip, 30, 60000);
        }
        if (body.action === 'join') limiter.take('join:' + ip, 240, 60000);
        if (!['state', 'host', 'join', 'recover'].includes(body.action)) {
          const who = crypto.createHash('sha256').update(body.token || ip).digest('hex');
          limiter.take('action:' + who, 120, 60000);
        }
      }
      if (body.action === 'host' && !host) throw new HttpError('That host password did not match. Please try again.', 403, 'HOST_REQUIRED');
      let result;
      if (body.action === 'state' || body.action === 'host') {
        result = view(await store.read(), body.token, { host });
      } else {
        result = await store.update((state) => {
          const out = applyAction(state, body, { host, now: Date.now() });
          const extra = out.extra || {};
          // Host recovery for someone else must not overwrite the host's identity.
          const ownToken = ['join', 'recover'].includes(body.action) && extra.token ? extra.token : body.token;
          return { ...view(state, ownToken, { host }), ...extra, ...(out.message ? { message: out.message } : {}) };
        }, { archiveReason: body.action === 'reset' ? 'host-reset' : null });
      }
      return json(res, { ...result, release: RELEASE, serverTime: new Date().toISOString() });
    } catch (error) {
      const status = error.statusCode >= 400 && error.statusCode <= 499 ? error.statusCode : 503;
      if (status === 429 || status === 503) res.setHeader('Retry-After', status === 429 ? '60' : '5');
      if (status === 503) logger.error('Game request temporarily unavailable', { code: error.code || 'INTERNAL' });
      return json(res, {
        error: status === 503 ? 'The game is reconnecting. Your progress is saved. Please try again shortly.' : error.message,
        code: status === 503 ? 'TEMPORARILY_UNAVAILABLE' : (error.code || 'INVALID_REQUEST'),
      }, status);
    }
  });
  server.requestTimeout = 15000;
  server.headersTimeout = 10000;
  server.keepAliveTimeout = 5000;
  return server;
}
async function main() {
  const dev = process.env.NINJA_DEV_MEMORY === '1' && !process.env.RENDER;
  if (!dev && (!process.env.DATABASE_URL || !process.env.HOST_PIN)) throw new Error('DATABASE_URL and HOST_PIN must be configured.');
  const store = dev ? new MemoryStore() : new PostgresStore({ connectionString: process.env.DATABASE_URL });
  await store.init();
  const server = createServer({ store, hostPin: process.env.HOST_PIN || (dev ? 'local-practice-only' : '') });
  server.listen(Number(process.env.PORT) || 3000, '0.0.0.0', () => console.log("Dillon's Secret Ninja " + RELEASE + ' ready'));
  let stopping = false;
  const stop = () => {
    if (stopping) return; stopping = true;
    const timeout = setTimeout(() => process.exit(1), 25000).unref();
    server.close(async () => { await store.close(); clearTimeout(timeout); process.exit(0); });
    server.closeIdleConnections();
  };
  process.on('SIGTERM', stop); process.on('SIGINT', stop);
}
if (require.main === module) main().catch(error => {
  console.error('Startup failed', { code: error.code || 'CONFIGURATION' }); process.exitCode = 1;
});
module.exports = { createServer, sameSecret, RateLimiter, RELEASE };
