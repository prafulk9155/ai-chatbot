'use strict';
const http = require('http');
const fs = require('fs');
const path = require('path');
const cfg = require('./config');
const { pool, migrate, waitForDb } = require('./db');
const chat = require('./chat');
const admin = require('./admin');
const llm = require('./llm');
const sec = require('./security');
const graph = require('./graph');
const embeddings = require('./embeddings');
const { pruneCache } = require('./savings');

const PUBLIC_DIR = path.join(__dirname, '..', 'public');
const STATIC = {
  '/widget.js': ['widget.js', 'application/javascript; charset=utf-8', 'public, max-age=300'],
  '/admin': ['admin.html', 'text/html; charset=utf-8', 'no-store'],
  '/demo': ['demo.html', 'text/html; charset=utf-8', 'no-store'],
};
const staticCache = new Map();
function serveStatic(res, [file, type, cache]) {
  let buf = staticCache.get(file);
  if (!buf || process.env.NODE_ENV !== 'production') { buf = fs.readFileSync(path.join(PUBLIC_DIR, file)); staticCache.set(file, buf); }
  const headers = { 'Content-Type': type, 'Cache-Control': cache, 'X-Content-Type-Options': 'nosniff' };
  if (type.startsWith('text/html')) Object.assign(headers, { 'X-Frame-Options': 'DENY', 'Referrer-Policy': 'no-referrer' });
  if (file === 'widget.js') headers['Access-Control-Allow-Origin'] = '*';
  res.writeHead(200, headers);
  res.end(buf);
}

function json(res, status, obj, extra = {}) {
  if (res.headersSent) return res.end();
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...extra });
  res.end(JSON.stringify(obj));
}

function readBody(req, limit) {
  return new Promise((resolve, reject) => {
    let size = 0; const chunks = [];
    req.on('data', c => {
      size += c.length;
      if (size > limit) { reject(Object.assign(new Error('Body too large'), { status: 413 })); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => {
      if (!chunks.length) return resolve({});
      try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); }
      catch { reject(Object.assign(new Error('Invalid JSON body'), { status: 400 })); }
    });
    req.on('error', reject);
  });
}

function corsPublic(req, res) {
  const origin = req.headers.origin;
  if (origin) {
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Vary', 'Origin');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, X-Product-Key, Authorization');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
    res.setHeader('Access-Control-Max-Age', '600');
  }
}

// Resolve which product a public request is for, and whether it is a trusted server call.
async function resolveProduct(req, body) {
  const auth = req.headers.authorization || '';
  if (auth.startsWith('Bearer sk_')) { // server-to-server: secret key + product slug
    const slug = String(body.product || '');
    const [r] = await pool.query('SELECT * FROM products WHERE slug = ? AND active = 1', [slug]);
    if (!r.length || !sec.safeEqual(r[0].secret_key_hash, sec.sha256(auth.slice(7)))) return { error: [401, 'Invalid product or secret key'] };
    return { product: r[0], trusted: true };
  }
  const key = String(req.headers['x-product-key'] || body.productKey || '');
  if (!key.startsWith('pk_')) return { error: [401, 'Missing product key (X-Product-Key: pk_...)'] };
  const [r] = await pool.query('SELECT * FROM products WHERE public_key = ? AND active = 1', [key]);
  if (!r.length) return { error: [401, 'Unknown or inactive product key'] };
  if (!sec.originAllowed(r[0], req.headers.origin)) return { error: [403, 'This website is not allowed to use this chatbot (allowed_origins)'] };
  return { product: r[0], trusted: false };
}

async function handleChat(req, res) {
  const body = await readBody(req, 64 * 1024);
  const { product, trusted, error } = await resolveProduct(req, body);
  if (error) return json(res, error[0], { error: error[1] });

  const message = String(body.message || '').trim();
  if (!message) return json(res, 400, { error: 'message is required' });
  if (message.length > cfg.limits.maxMessageChars) return json(res, 400, { error: `message too long (max ${cfg.limits.maxMessageChars} chars)` });

  const ip = sec.clientIp(req);
  const rl = sec.rateLimit(product.id, ip, trusted);
  if (!rl.ok) return json(res, 429, { error: 'Too many messages, please wait a bit.', retryAfterSec: rl.retryAfterSec }, { 'Retry-After': String(rl.retryAfterSec) });

  const opts = {
    message,
    sessionId: body.sessionId,
    ipHash: sec.ipHash(ip),
    userRef: trusted ? String(body.userRef || '').slice(0, 120) || null : null,
    serverContext: trusted && body.context ? String(body.context).slice(0, cfg.limits.maxContextChars) : null,
  };
  const ctl = new AbortController();
  res.on('close', () => { if (!res.writableFinished) ctl.abort(new Error('client disconnected')); });
  opts.signal = ctl.signal;

  if (body.stream === false) { // plain JSON response (simplest for backends)
    try {
      const r = await chat.answer(product, opts, () => {});
      return json(res, 200, { sessionId: r.sessionId, answer: r.text, sources: r.sources, provider: r.provider, latencyMs: r.latencyMs });
    } catch (e) { return json(res, e.status || 500, { error: e.status === 503 ? 'AI is busy right now, please try again shortly.' : 'Something went wrong' }); }
  }

  // Server-Sent Events stream
  res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-store', 'X-Accel-Buffering': 'no', Connection: 'keep-alive' });
  const emit = (event, data) => { if (!res.writableEnded) res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`); };
  try {
    await chat.answer(product, opts, emit);
  } catch (e) {
    if (!ctl.signal.aborted) {
      console.error('[chat]', product.slug, e.message);
      emit('error', { error: e.status === 503 ? 'AI is busy right now, please try again shortly.' : 'Something went wrong' });
    }
  }
  res.end();
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  const p = url.pathname.replace(/\/+$/, '') || '/';
  try {
    if (p === '/health') {
      let db = 'ok';
      try { await pool.query('SELECT 1'); } catch { db = 'down'; }
      return json(res, db === 'ok' ? 200 : 503, { status: db === 'ok' ? 'ok' : 'degraded', db, providers: llm.status().map(x => x.name) });
    }
    if (req.method === 'GET' && STATIC[p]) return serveStatic(res, STATIC[p]);
    if (p === '/') return json(res, 200, { service: 'ai-chatbot', widget: '/widget.js', admin: '/admin', demo: '/demo', docs: 'see README' });

    // ---------- public API ----------
    if (p.startsWith('/v1/')) {
      corsPublic(req, res);
      if (req.method === 'OPTIONS') { res.writeHead(204); return res.end(); }
      if (p === '/v1/chat' && req.method === 'POST') return await handleChat(req, res);
      if (p === '/v1/config' && req.method === 'GET') { // public info for the widget
        const key = url.searchParams.get('key') || req.headers['x-product-key'] || '';
        const [r] = await pool.query('SELECT name, welcome_message, allowed_origins, active FROM products WHERE public_key = ?', [key]);
        if (!r.length || !r[0].active) return json(res, 404, { error: 'Unknown product key' });
        if (!sec.originAllowed(r[0], req.headers.origin)) return json(res, 403, { error: 'Origin not allowed' });
        return json(res, 200, { name: r[0].name, welcome: r[0].welcome_message || `Hi! Ask me anything about ${r[0].name}.` });
      }
      return json(res, 404, { error: 'Not found' });
    }

    // ---------- admin API ----------
    if (p.startsWith('/admin/api/')) {
      if (!cfg.adminToken || cfg.adminToken.length < 24) return json(res, 503, { error: 'ADMIN_TOKEN not configured (min 24 chars)' });
      const auth = req.headers.authorization || '';
      if (!sec.safeEqual(auth, `Bearer ${cfg.adminToken}`)) return json(res, 401, { error: 'Unauthorized' });
      const body = ['POST', 'PUT'].includes(req.method) ? await readBody(req, 5 * 1024 * 1024) : {};
      const out = await admin.handle(req.method, p.slice('/admin/api'.length), body, url.searchParams);
      return json(res, 200, out);
    }

    json(res, 404, { error: 'Not found' });
  } catch (e) {
    if (!e.status || e.status >= 500) console.error(req.method, p, e);
    json(res, e.status || 500, { error: e.status ? e.message : 'Internal error' });
  }
});

async function start() {
  await waitForDb();
  await migrate();
  const prov = llm.status();
  console.log(`LLM providers (fallback order): ${prov.map(x => `${x.name}:${x.model}`).join(' → ') || 'NONE — set LLM_PROVIDERS and keys'}`);
  if (cfg.embed.provider) console.log(`Search by meaning: ${cfg.embed.enabled ? `${cfg.embed.provider}:${cfg.embed.model}` : 'OFF — EMBED_PROVIDER needs a key, base URL and model'}`);
  server.listen(cfg.port, () => console.log(`ai-chatbot listening on :${cfg.port}`));
  graph.syncAll().then(embeddings.syncAll).catch(e => console.error('[graph]', e.message)); // rows added before an upgrade or directly in SQL
  const prune = () => pruneCache().catch(e => console.error('[cache]', e.message));
  prune();
  setInterval(prune, 6 * 3600e3).unref();
}

if (require.main === module) start().catch(e => { console.error('Startup failed:', e.message); process.exit(1); });
module.exports = { server, start };
