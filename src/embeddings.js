'use strict';
// Optional search by meaning ("fees" finds "price"), on top of the word and graph search.
// Off unless EMBED_PROVIDER is set. Uses an OpenAI-compatible /embeddings endpoint, separate from the chat LLM.
//   - every row is embedded once, in the background, and again only when its text changes
//   - a question is embedded only when word search is not sure (see retrieval.js)
//   - any failure falls back to word search: saving and chatting never depend on this service
const { pool } = require('./db');
const cfg = require('./config');
const graph = require('./graph');
const { sha256 } = require('./security');

const BATCH = 32;
const MAX_CACHE_BYTES = 24 * 1024 * 1024; // vectors kept in memory, all products together
const e = cfg.embed;
let pausedUntil = 0;

async function request(input, timeoutMs) {
  if (Date.now() < pausedUntil) throw new Error('paused after an error');
  try {
    const res = await fetch(`${e.baseUrl}/embeddings`, {
      method: 'POST',
      signal: AbortSignal.timeout(timeoutMs),
      headers: { 'Content-Type': 'application/json', ...(e.apiKey ? { Authorization: `Bearer ${e.apiKey}` } : {}) },
      body: JSON.stringify({ model: e.model, input }),
    });
    if (!res.ok) throw new Error(`${e.provider} ${res.status}: ${(await res.text()).slice(0, 200)}`);
    const data = (await res.json()).data;
    if (!Array.isArray(data) || data.length !== input.length) throw new Error(`${e.provider}: unexpected response`);
    return data.map((d, i) => ({ i: d.index ?? i, v: pack(d.embedding) })).sort((a, b) => a.i - b.i).map(d => d.v);
  } catch (err) {
    pausedUntil = Math.max(pausedUntil, Date.now() + 60e3);
    throw err;
  }
}

/** Unit vector stored as one signed byte per dimension: 4x smaller, with nearly the same cosine. */
function pack(v) {
  if (!Array.isArray(v) || !v.length || !v.every(Number.isFinite)) throw new Error('invalid embedding');
  const max = v.reduce((m, x) => Math.max(m, Math.abs(x)), 0) || 1;
  return Int8Array.from(v, x => Math.round((x / max) * 127));
}
function cosine(a, b) {
  if (a.length !== b.length) return 0;
  let dot = 0, na = 0, nb = 0;
  for (let i = 0; i < a.length; i++) { dot += a[i] * b[i]; na += a[i] * a[i]; nb += b[i] * b[i]; }
  return na && nb ? dot / Math.sqrt(na * nb) : 0;
}

const textOf = r => `${r.title}\n${r.tags || ''}\n${r.content}`.slice(0, 2000);

async function embedPending(productId) {
  let last = 0;
  for (;;) {
    const [rows] = await pool.query(
      `SELECT k.id, k.title, k.tags, k.content, k.updated_at, v.model, v.text_hash FROM knowledge k
         LEFT JOIN knowledge_vectors v ON v.knowledge_id = k.id
        WHERE k.product_id = ? AND k.id > ? AND (v.knowledge_id IS NULL OR v.model <> ? OR v.source_at IS NULL OR v.source_at <> k.updated_at)
        ORDER BY k.id LIMIT ?`, [productId, last, e.model, BATCH]);
    if (!rows.length) return;
    last = rows[rows.length - 1].id;
    for (const r of rows) r.hash = sha256(textOf(r));
    const same = rows.filter(r => r.model === e.model && r.text_hash === r.hash); // only priority or on/off changed
    for (const r of same) await pool.query('UPDATE knowledge_vectors SET source_at = ? WHERE knowledge_id = ?', [r.updated_at, r.id]);
    const changed = rows.filter(r => !same.includes(r));
    if (!changed.length) continue;
    const vecs = await request(changed.map(textOf), 30000);
    // INSERT ... SELECT skips rows that were deleted while the request was running
    for (let i = 0; i < changed.length; i++) {
      const r = changed[i];
      await pool.query(
        `REPLACE INTO knowledge_vectors (knowledge_id, model, source_at, text_hash, vec) SELECT id, ?, ?, ?, ? FROM knowledge WHERE id = ?`,
        [e.model, r.updated_at, r.hash, Buffer.from(vecs[i].buffer), r.id]);
    }
  }
}

const running = new Map(); // product id -> { again }
/** Embed new and changed rows in the background. Safe to call often. */
function sync(productId) {
  if (!e.enabled || Date.now() < pausedUntil) return;
  const job = running.get(productId);
  if (job) { job.again = true; return; }
  const mine = { again: false };
  running.set(productId, mine);
  embedPending(productId)
    .catch(err => { mine.again = false; console.warn('[embed]', err.message); })
    .finally(() => { running.delete(productId); if (mine.again) sync(productId); });
}

async function syncAll() {
  if (!e.enabled) return;
  const [ps] = await pool.query('SELECT DISTINCT product_id AS id FROM knowledge');
  for (const p of ps) sync(p.id);
}

/** How many rows are ready, for the admin page and for cached answers. */
async function state(productId) {
  if (!e.enabled) return { enabled: false };
  const [[r]] = await pool.query(
    `SELECT COUNT(*) AS n, COALESCE(SUM(v.model = ? AND v.source_at = k.updated_at), 0) AS ready, COALESCE(SUM(CRC32(v.text_hash)), 0) AS checksum FROM knowledge k
       LEFT JOIN knowledge_vectors v ON v.knowledge_id = k.id WHERE k.product_id = ?`, [e.model, productId]);
  return { enabled: true, model: e.model, rows: +r.n, ready: +r.ready, version: `${e.model}:${r.ready}:${r.checksum}` };
}

const loaded = new Map(); // product id -> { version, rows, bytes }; oldest first
async function vectors(productId, version) {
  const hit = loaded.get(productId);
  if (hit && hit.version === version) { loaded.delete(productId); loaded.set(productId, hit); return hit.rows; }
  const [found] = await pool.query(
    `SELECT k.id, v.vec FROM knowledge k JOIN knowledge_vectors v ON v.knowledge_id = k.id AND v.model = ?
      WHERE k.product_id = ? AND k.active = 1`, [e.model, productId]);
  const rows = found.map(r => ({ id: r.id, v: Int8Array.from(new Int8Array(r.vec.buffer, r.vec.byteOffset, r.vec.length)) }));
  loaded.delete(productId);
  loaded.set(productId, { version, rows, bytes: rows.reduce((n, r) => n + r.v.length, 0) });
  let total = [...loaded.values()].reduce((n, l) => n + l.bytes, 0);
  for (const [id, l] of loaded) { if (total <= MAX_CACHE_BYTES || id === productId) break; loaded.delete(id); total -= l.bytes; }
  return rows;
}

const questions = new Map(); // question -> vector, so a repeated question is embedded once
async function questionVector(question) {
  const key = question.toLowerCase().trim();
  let v = questions.get(key);
  if (!v) {
    [v] = await request([question.slice(0, 2000)], e.timeoutMs);
    questions.set(key, v);
    if (questions.size > 500) questions.delete(questions.keys().next().value);
  }
  return v;
}

/** @returns {Promise<Map<number, number>>} row id -> similarity, best rows only; empty when off or failing */
async function nearest(productId, question) {
  if (!e.enabled || Date.now() < pausedUntil) return new Map();
  try {
    const [kb, own] = await Promise.all([graph.state(productId), state(productId)]);
    if (own.ready < own.rows) sync(productId);
    const rows = await vectors(productId, `${kb.fingerprint}:${own.version}`);
    if (!rows.length) return new Map();
    const q = await questionVector(question);
    const best = rows.map(r => [r.id, cosine(q, r.v)]).filter(r => r[1] >= e.minScore).sort((a, b) => b[1] - a[1]).slice(0, 5);
    return new Map(best.filter(r => r[1] >= best[0][1] - 0.08));
  } catch (err) {
    console.warn('[embed]', err.message);
    return new Map();
  }
}

module.exports = { sync, syncAll, state, nearest, pack, cosine };
