'use strict';
// Knowledge graph, built from the saved rows WITHOUT any LLM call.
//   kg_entities  topics found in rows (title words and phrases, tags, important content words)
//   kg_links     row <-> topic; subject: 0 = mentioned in the text, 1 = part of the title or a tag, 2 = the whole title or tag
//   kg_edges     row -> row; 'ref' = foreign key of an imported table, 'next' = following part of a split text
const { pool } = require('./db');
const { stems, phrases } = require('./text');

const MAX_MENTIONS = 40;   // content words stored per row
const BATCH = 100;

/** Topics of one row: Map name -> { weight, subject } */
function topicsOf(row) {
  const out = new Map();
  const put = (name, weight, subject) => {
    const cur = out.get(name);
    if (!cur || cur.weight < weight) out.set(name, { weight, subject: Math.max(subject, cur ? cur.subject : 0) });
  };
  const title = String(row.title).replace(/\(part \d+\/\d+\)\s*$/i, '');
  const whole = s => { const n = stems(s).join(' '); if (n && n.length <= 120) put(n, 3, 2); };
  whole(title);
  String(row.tags || '').split(',').forEach(whole);
  for (const p of phrases(title)) put(p, 2 + (p.split(' ').length - 1) * 0.5, 1);
  for (const tag of String(row.tags || '').split(',')) for (const p of phrases(tag)) put(p, 2, 1);
  const tf = new Map();
  for (const w of stems(row.content)) tf.set(w, (tf.get(w) || 0) + 1);
  [...tf].sort((a, b) => b[1] - a[1]).slice(0, MAX_MENTIONS)
    .forEach(([w, n]) => put(w, Math.min(1.5, 0.7 + n * 0.1), 0));
  return out;
}

async function indexBatch(productId, rows) {
  const ids = rows.map(r => r.id);
  const topics = rows.map(topicsOf);
  const names = [...new Set(topics.flatMap(t => [...t.keys()]))];
  const idOf = new Map();
  for (let i = 0; i < names.length; i += 500) {
    const part = names.slice(i, i + 500);
    await pool.query('INSERT IGNORE INTO kg_entities (product_id, name) VALUES ?', [part.map(n => [productId, n])]);
    const [found] = await pool.query('SELECT id, name FROM kg_entities WHERE product_id = ? AND name IN (?)', [productId, part]);
    for (const e of found) idOf.set(e.name, e.id);
  }
  const links = [];
  rows.forEach((r, i) => {
    for (const [name, t] of topics[i]) if (idOf.has(name)) links.push([r.id, idOf.get(name), t.weight, t.subject]);
  });
  await pool.query('DELETE FROM kg_links WHERE knowledge_id IN (?)', [ids]);
  for (let i = 0; i < links.length; i += 1000) {
    await pool.query('INSERT IGNORE INTO kg_links (knowledge_id, entity_id, weight, subject) VALUES ?', [links.slice(i, i + 1000)]);
  }
  // updated_at is set to itself so indexing does not look like an edit
  const readUpTo = rows.reduce((m, r) => (r.updated_at > m ? r.updated_at : m), rows[0].updated_at);
  await pool.query('UPDATE knowledge SET indexed_at = updated_at, updated_at = updated_at WHERE id IN (?) AND updated_at <= ?', [ids, readUpTo]);
}

const running = new Map(); // product id -> promise, so one product is never indexed twice in parallel

async function indexPending(productId) {
  let done = 0, last = 0;
  for (;;) {
    const [rows] = await pool.query(
      `SELECT id, title, content, tags, updated_at FROM knowledge
        WHERE product_id = ? AND id > ? AND (indexed_at IS NULL OR indexed_at <> updated_at) ORDER BY id LIMIT ?`, [productId, last, BATCH]);
    if (!rows.length) return done;
    await indexBatch(productId, rows);
    last = rows[rows.length - 1].id;
    done += rows.length;
  }
}

/** Index every new or changed row of a product (also rows written directly in SQL). */
function sync(productId) {
  const next = (running.get(productId) || Promise.resolve()).catch(() => {}).then(() => indexPending(productId));
  running.set(productId, next);
  const clear = () => { if (running.get(productId) === next) running.delete(productId); };
  next.then(clear, clear);
  return next;
}

async function syncAll() {
  const [ps] = await pool.query('SELECT DISTINCT product_id AS id FROM knowledge WHERE indexed_at IS NULL OR indexed_at <> updated_at');
  for (const p of ps) await sync(p.id);
}

async function rebuild(productId) {
  await pool.query('UPDATE knowledge SET indexed_at = NULL, updated_at = updated_at WHERE product_id = ?', [productId]);
  const rows = await sync(productId);
  await pool.query('DELETE e FROM kg_entities e LEFT JOIN kg_links l ON l.entity_id = e.id WHERE e.product_id = ? AND l.entity_id IS NULL', [productId]);
  return rows;
}

/** Fingerprint of a product's knowledge. It changes on any edit, so cached answers expire by themselves. */
async function state(productId) {
  const [[s]] = await pool.query(
    `SELECT COUNT(*) AS n, COALESCE(SUM(active), 0) AS act, COALESCE(MAX(updated_at), 0) AS last, COALESCE(SUM(UNIX_TIMESTAMP(updated_at)), 0) AS total,
            COALESCE(SUM(indexed_at IS NULL OR indexed_at <> updated_at), 0) AS pending
       FROM knowledge WHERE product_id = ?`, [productId]);
  return { rows: +s.n, pending: +s.pending, fingerprint: `${s.n}:${s.act}:${+new Date(s.last)}:${s.total}` };
}

/** Overview for the admin page. */
async function summary(productId) {
  const [[c]] = await pool.query(
    `SELECT (SELECT COUNT(*) FROM knowledge WHERE product_id = ?) AS row_count,
            (SELECT COUNT(DISTINCT l.entity_id) FROM kg_links l JOIN knowledge k ON k.id = l.knowledge_id WHERE k.product_id = ?) AS topics,
            (SELECT COUNT(*) FROM kg_links l JOIN knowledge k ON k.id = l.knowledge_id WHERE k.product_id = ?) AS links,
            (SELECT COUNT(*) FROM kg_edges g JOIN knowledge k ON k.id = g.from_id WHERE k.product_id = ?) AS edges`,
    [productId, productId, productId, productId]);
  const [top] = await pool.query(
    `SELECT e.id, e.name, COUNT(*) AS rows_linked, SUM(l.subject > 0) AS rows_about
       FROM kg_links l JOIN kg_entities e ON e.id = l.entity_id
      WHERE e.product_id = ? GROUP BY e.id, e.name HAVING rows_about > 0
      ORDER BY rows_linked DESC, e.name LIMIT 40`, [productId]);
  const byTopic = new Map(top.map(t => [t.id, []]));
  if (top.length) {
    const [ls] = await pool.query(
      `SELECT l.entity_id, k.id, k.title FROM kg_links l JOIN knowledge k ON k.id = l.knowledge_id
        WHERE l.entity_id IN (?) ORDER BY l.subject DESC, k.id LIMIT 2000`, [top.map(t => t.id)]);
    for (const l of ls) { const a = byTopic.get(l.entity_id); if (a.length < 6) a.push({ id: l.id, title: l.title }); }
  }
  return { rows: c.row_count, topics: c.topics, links: c.links, edges: c.edges,
    top: top.map(t => ({ name: t.name, rows: +t.rows_linked, sample: byTopic.get(t.id) })) };
}

module.exports = { topicsOf, sync, syncAll, rebuild, state, summary };
