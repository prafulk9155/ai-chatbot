'use strict';
// Admin API: manage products and their knowledge. Auth: Authorization: Bearer <ADMIN_TOKEN>
const { pool } = require('./db');
const { chunk, search } = require('./retrieval');
const { randomKey, sha256 } = require('./security');
const chat = require('./chat');
const llm = require('./llm');
const graph = require('./graph');
const dbImport = require('./db-import');
const embeddings = require('./embeddings');

const SLUG_RE = /^[a-z0-9][a-z0-9-]{1,62}$/;
const bad = (msg, status = 400) => Object.assign(new Error(msg), { status });
const str = (v, max) => (v == null ? null : String(v).trim().slice(0, max));

const PUBLIC_FIELDS = 'id, slug, name, description, instructions, welcome_message, public_key, allowed_origins, model, active, created_at, updated_at';

async function productBySlug(slug) {
  const [r] = await pool.query(`SELECT * FROM products WHERE slug = ?`, [slug]);
  if (!r.length) throw bad('Product not found', 404);
  return r[0];
}

/** Call after every knowledge change: expires cached answers and updates the graph. */
async function knowledgeChanged(productId) {
  await pool.query('UPDATE products SET kb_version = kb_version + 1 WHERE id = ?', [productId]);
  await graph.sync(productId);
  embeddings.sync(productId); // in the background
}

const routes = [
  // ---------- products ----------
  ['GET', /^\/products$/, async () => {
    const [rows] = await pool.query(
      `SELECT ${PUBLIC_FIELDS.split(', ').map(f => 'p.' + f).join(', ')},
              (SELECT COUNT(*) FROM knowledge k WHERE k.product_id = p.id) AS knowledge_count,
              (SELECT COUNT(*) FROM chat_messages m WHERE m.product_id = p.id AND m.role='user' AND m.created_at > NOW() - INTERVAL 1 DAY) AS questions_24h
         FROM products p ORDER BY p.name`);
    return rows;
  }],

  ['POST', /^\/products$/, async (_m, body) => {
    const slug = str(body.slug, 64);
    if (!slug || !SLUG_RE.test(slug)) throw bad('slug must be lowercase letters, numbers and dashes (2-63 chars)');
    if (!str(body.name, 150)) throw bad('name is required');
    const publicKey = randomKey('pk');
    const secretKey = randomKey('sk', 32);
    await pool.query(
      `INSERT INTO products (slug, name, description, instructions, welcome_message, public_key, secret_key_hash, allowed_origins, model)
       VALUES (?,?,?,?,?,?,?,?,?)`,
      [slug, str(body.name, 150), str(body.description, 5000), str(body.instructions, 5000), str(body.welcome_message, 500),
        publicKey, sha256(secretKey), str(body.allowed_origins, 2000), str(body.model, 120)]).catch(e => {
      if (e.code === 'ER_DUP_ENTRY') throw bad('A product with this slug already exists', 409);
      throw e;
    });
    return { slug, publicKey, secretKey, note: 'Save the secretKey now — it is shown only once.' };
  }],

  ['GET', /^\/products\/([\w-]+)$/, async (m) => {
    const p = await productBySlug(m[1]);
    const { secret_key_hash, ...rest } = p; // eslint-disable-line no-unused-vars
    return rest;
  }],

  ['PUT', /^\/products\/([\w-]+)$/, async (m, body) => {
    const p = await productBySlug(m[1]);
    const fields = ['name', 'description', 'instructions', 'welcome_message', 'allowed_origins', 'model', 'active'];
    const sets = [], vals = [];
    for (const f of fields) if (f in body) {
      sets.push(`${f} = ?`);
      vals.push(f === 'active' ? (body[f] ? 1 : 0) : str(body[f], f === 'name' ? 150 : 5000));
    }
    if (!sets.length) throw bad('Nothing to update');
    await pool.query(`UPDATE products SET ${sets.join(', ')}, kb_version = kb_version + 1 WHERE id = ?`, [...vals, p.id]);
    return { ok: true };
  }],

  ['DELETE', /^\/products\/([\w-]+)$/, async (m) => {
    const p = await productBySlug(m[1]);
    await pool.query('DELETE FROM products WHERE id = ?', [p.id]);
    return { ok: true, deleted: p.slug };
  }],

  ['POST', /^\/products\/([\w-]+)\/rotate-keys$/, async (m) => {
    const p = await productBySlug(m[1]);
    const publicKey = randomKey('pk'), secretKey = randomKey('sk', 32);
    await pool.query('UPDATE products SET public_key = ?, secret_key_hash = ? WHERE id = ?', [publicKey, sha256(secretKey), p.id]);
    return { publicKey, secretKey, note: 'Old keys stop working immediately. Update your widget and backends.' };
  }],

  // ---------- knowledge ----------
  ['GET', /^\/products\/([\w-]+)\/knowledge$/, async (m, _b, q) => {
    const p = await productBySlug(m[1]);
    const term = q.get('q');
    const limit = Math.min(+q.get('limit') || 200, 1000);
    const [rows] = term
      ? await pool.query(`SELECT id, title, LEFT(content, 300) AS preview, CHAR_LENGTH(content) AS chars, tags, source, priority, active, updated_at
                            FROM knowledge WHERE product_id = ? AND (title LIKE ? OR content LIKE ? OR tags LIKE ?)
                           ORDER BY priority DESC, id DESC LIMIT ?`, [p.id, `%${term}%`, `%${term}%`, `%${term}%`, limit])
      : await pool.query(`SELECT id, title, LEFT(content, 300) AS preview, CHAR_LENGTH(content) AS chars, tags, source, priority, active, updated_at
                            FROM knowledge WHERE product_id = ? ORDER BY priority DESC, id DESC LIMIT ?`, [p.id, limit]);
    return rows;
  }],

  // body: {title, content, tags?, source?, priority?}  or  {items: [ ...same ]}  — long content is auto-split
  ['POST', /^\/products\/([\w-]+)\/knowledge$/, async (m, body) => {
    const p = await productBySlug(m[1]);
    const items = Array.isArray(body.items) ? body.items : [body];
    if (!items.length || items.length > 500) throw bad('Send 1-500 items');
    if (items.some(it => !it || !str(it.title, 255) || !String(it.content || '').trim())) throw bad('Each item needs title and content');
    const ids = [];
    for (const it of items) {
      const title = str(it.title, 255), content = String(it.content).trim();
      const parts = chunk(content);
      for (let i = 0; i < parts.length; i++) {
        const [r] = await pool.query(
          'INSERT INTO knowledge (product_id, title, content, tags, source, priority) VALUES (?,?,?,?,?,?)',
          [p.id, parts.length > 1 ? `${title} (part ${i + 1}/${parts.length})`.slice(0, 255) : title,
            parts[i], str(it.tags, 500), str(it.source, 255), Math.max(0, Math.min(9, +it.priority || 0))]);
        if (i) await pool.query("INSERT IGNORE INTO kg_edges (from_id, to_id, rel) VALUES (?,?,'next')", [ids[ids.length - 1], r.insertId]);
        ids.push(r.insertId);
      }
    }
    await knowledgeChanged(p.id);
    return { ok: true, created: ids.length, ids };
  }],

  ['GET', /^\/knowledge\/(\d+)$/, async (m) => {
    const [r] = await pool.query('SELECT * FROM knowledge WHERE id = ?', [m[1]]);
    if (!r.length) throw bad('Not found', 404);
    return r[0];
  }],

  ['PUT', /^\/knowledge\/(\d+)$/, async (m, body) => {
    const sets = [], vals = [];
    for (const f of ['title', 'content', 'tags', 'source', 'priority', 'active']) if (f in body) {
      sets.push(`${f} = ?`);
      vals.push(f === 'priority' ? Math.max(0, Math.min(9, +body[f] || 0)) : f === 'active' ? (body[f] ? 1 : 0)
        : f === 'content' ? String(body[f]) : str(body[f], f === 'title' ? 255 : 500));
    }
    if (!sets.length) throw bad('Nothing to update');
    const [k] = await pool.query('SELECT product_id FROM knowledge WHERE id = ?', [m[1]]);
    if (!k.length) throw bad('Not found', 404);
    await pool.query(`UPDATE knowledge SET ${sets.join(', ')}, indexed_at = NULL WHERE id = ?`, [...vals, m[1]]);
    await pool.query('UPDATE knowledge_vectors SET source_at = NULL WHERE knowledge_id = ?', [m[1]]);
    await knowledgeChanged(k[0].product_id);
    return { ok: true };
  }],

  ['DELETE', /^\/knowledge\/(\d+)$/, async (m) => {
    const [k] = await pool.query('SELECT product_id FROM knowledge WHERE id = ?', [m[1]]);
    if (!k.length) throw bad('Not found', 404);
    await pool.query('DELETE FROM knowledge WHERE id = ?', [m[1]]);
    await knowledgeChanged(k[0].product_id);
    return { ok: true };
  }],

  // ---------- one-time import from another database ----------
  // body: {host, port?, user, password, database, tls?}  — used for this request only, never stored
  ['POST', /^\/import\/db\/tables$/, async (_m, body) => dbImport.listTables(body)],

  // body: {connection: {...}, tables: [{name, columns: [...]}]}
  ['POST', /^\/products\/([\w-]+)\/import\/db$/, async (m, body) => {
    const p = await productBySlug(m[1]);
    const result = await dbImport.importTables(p.id, body.connection, body.tables);
    await knowledgeChanged(p.id);
    return result;
  }],

  // ---------- knowledge graph ----------
  ['GET', /^\/products\/([\w-]+)\/graph$/, async (m) => {
    const p = await productBySlug(m[1]);
    const [g, meaning] = await Promise.all([graph.summary(p.id), embeddings.state(p.id)]);
    return { ...g, meaning };
  }],
  ['POST', /^\/products\/([\w-]+)\/graph\/rebuild$/, async (m) => {
    const p = await productBySlug(m[1]);
    return { ok: true, rows: await graph.rebuild(p.id) };
  }],

  // ---------- insights ----------
  ['GET', /^\/products\/([\w-]+)\/questions$/, async (m, _b, q) => {
    const p = await productBySlug(m[1]);
    const onlyMissing = q.get('unanswered') === '1';
    const [rows] = await pool.query(
      `SELECT id, session_id, content, no_context, created_at FROM chat_messages
        WHERE product_id = ? AND role = 'user' ${onlyMissing ? 'AND no_context = 1' : ''}
        ORDER BY id DESC LIMIT ?`, [p.id, Math.min(+q.get('limit') || 100, 500)]);
    return rows;
  }],

  ['GET', /^\/sessions\/([0-9a-f-]{36})$/, async (m) => {
    const [rows] = await pool.query('SELECT role, content, provider, latency_ms, created_at FROM chat_messages WHERE session_id = ? ORDER BY id', [m[1]]);
    return rows;
  }],

  ['GET', /^\/stats$/, async () => {
    const [[t]] = await pool.query(
      `SELECT (SELECT COUNT(*) FROM products) AS products,
              (SELECT COUNT(*) FROM knowledge) AS knowledge_rows,
              (SELECT COUNT(*) FROM chat_messages WHERE role='user' AND created_at > NOW() - INTERVAL 1 DAY) AS questions_24h,
              (SELECT COUNT(*) FROM chat_messages WHERE role='user' AND no_context=1 AND created_at > NOW() - INTERVAL 1 DAY) AS unanswered_24h,
              (SELECT COUNT(*) FROM chat_messages WHERE role='assistant' AND provider IN ('cache','rule') AND created_at > NOW() - INTERVAL 1 DAY) AS saved_calls_24h,
              (SELECT COUNT(*) FROM chat_messages WHERE role='assistant' AND provider NOT IN ('cache','rule') AND created_at > NOW() - INTERVAL 1 DAY) AS llm_calls_24h,
              (SELECT COALESCE(SUM(prompt_tokens + completion_tokens), 0) FROM chat_messages WHERE role='assistant' AND created_at > NOW() - INTERVAL 1 DAY) AS tokens_24h`);
    return { ...t, providers: llm.status() };
  }],

  // Try a question without saving and see exactly which knowledge was used. contextOnly: true = no LLM call at all.
  ['POST', /^\/products\/([\w-]+)\/test$/, async (m, body) => {
    const p = await productBySlug(m[1]);
    const message = str(body.message, 1500);
    if (!message) throw bad('message is required');
    await graph.sync(p.id);
    const chunks = await search(p.id, message);
    const [[t]] = await pool.query('SELECT COALESCE(SUM(CHAR_LENGTH(content)), 0) AS chars FROM knowledge WHERE product_id = ? AND active = 1', [p.id]);
    const info = {
      contextChars: chunks.reduce((n, c) => n + c.content.length, 0), knowledgeChars: +t.chars,
      retrieved: chunks.map(c => ({ id: c.id, title: c.title, score: c.score, pinned: c.pinned, via: c.via, content: c.content })),
    };
    if (body.contextOnly) return info;
    const t0 = Date.now();
    const r = await llm.streamChat([{ role: 'system', content: chat.systemPrompt(p, chunks, str(body.context, 4000)) }, { role: 'user', content: message }], { model: p.model || undefined });
    return { answer: r.text, provider: r.provider, model: r.model, latencyMs: Date.now() - t0,
      promptTokens: r.promptTokens, completionTokens: r.completionTokens, ...info };
  }],
];

async function handle(method, path, body, query) {
  for (const [m, re, fn] of routes) {
    if (m !== method) continue;
    const match = path.match(re);
    if (match) return fn(match, body || {}, query);
  }
  throw bad('Not found', 404);
}

module.exports = { handle };
