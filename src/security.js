'use strict';
const crypto = require('crypto');
const cfg = require('./config');

const sha256 = (s) => crypto.createHash('sha256').update(String(s)).digest('hex');
const randomKey = (prefix, bytes = 24) => `${prefix}_${crypto.randomBytes(bytes).toString('base64url')}`;

function safeEqual(a, b) {
  const A = Buffer.from(String(a)), B = Buffer.from(String(b));
  return A.length === B.length && crypto.timingSafeEqual(A, B);
}

function clientIp(req) {
  if (cfg.trustProxy) {
    const xf = req.headers['x-forwarded-for'];
    if (xf) return String(xf).split(',')[0].trim();
  }
  return req.socket.remoteAddress || '';
}
const ipHash = (ip) => sha256('ip:' + ip).slice(0, 16); // store a hash, never the raw IP

// ---- simple in-memory sliding-window limiter (single instance is fine for this service) ----
const buckets = new Map();
function hit(key, limit, windowMs) {
  const now = Date.now();
  let b = buckets.get(key);
  if (!b || b.reset <= now) { b = { count: 0, reset: now + windowMs }; buckets.set(key, b); }
  b.count++;
  return { ok: b.count <= limit, remaining: Math.max(0, limit - b.count), resetMs: b.reset - now };
}
setInterval(() => { const now = Date.now(); for (const [k, b] of buckets) if (b.reset <= now) buckets.delete(k); }, 60e3).unref();

function rateLimit(productId, ip, trusted) {
  const mult = trusted ? 10 : 1; // server-to-server calls (secret key) get 10x
  const checks = [
    hit(`m:${productId}:${ip}`, cfg.limits.perMinute * mult, 60e3),
    hit(`d:${productId}:${ip}`, cfg.limits.perDay * mult, 86400e3),
    hit(`p:${productId}`, cfg.limits.productPerDay, 86400e3),
  ];
  const bad = checks.find(c => !c.ok);
  return bad ? { ok: false, retryAfterSec: Math.ceil(bad.resetMs / 1000) } : { ok: true };
}

function originAllowed(product, origin) {
  const list = String(product.allowed_origins || '').split(',').map(s => s.trim().replace(/\/+$/, '')).filter(Boolean);
  if (!list.length || list.includes('*')) return true;   // not restricted
  if (!origin) return false;                               // browser call without Origin on a restricted product
  return list.some(o => o === origin || (o.startsWith('*.') && origin.endsWith(o.slice(1))));
}

module.exports = { sha256, randomKey, safeEqual, clientIp, ipHash, rateLimit, originAllowed };
