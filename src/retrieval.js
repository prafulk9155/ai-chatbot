'use strict';
// Finds the knowledge rows most relevant to a question, per product.
// Uses MariaDB/MySQL FULLTEXT (no vector DB, no embedding API needed).
const { pool } = require('./db');
const cfg = require('./config');

const STOP = new Set(('a an and are as at be by can could do does for from had has have how i if in is it its me my of on or our please '
  + 'should so tell than that the their them then there these they this to was we what when where which who why will with would you your '
  + 'kya hai hain ka ki ke ko me mein se aur bhi kaise kab kahan').split(' '));

function keywords(q) {
  return [...new Set(String(q).toLowerCase().normalize('NFKC')
    .replace(/[^\p{L}\p{N}\s-]/gu, ' ')
    .split(/\s+/)
    .filter(w => w.length >= 2 && !STOP.has(w)))].slice(0, 12);
}

/**
 * @returns {Promise<Array<{id,title,content,score}>>}
 */
async function search(productId, question, topK = cfg.rag.topK) {
  const words = keywords(question);
  let rows = [];

  if (words.length) {
    // 1) FULLTEXT natural-language relevance (handles ranking, stemming-free but word-weighted)
    const q = words.join(' ');
    [rows] = await pool.query(
      `SELECT id, title, content, priority,
              MATCH(title, content, tags) AGAINST (? IN NATURAL LANGUAGE MODE) AS score
         FROM knowledge
        WHERE product_id = ? AND active = 1
          AND MATCH(title, content, tags) AGAINST (? IN NATURAL LANGUAGE MODE)
        ORDER BY score + priority * 0.5 DESC
        LIMIT ?`, [q, productId, q, topK]);

    // 2) Fallback for short words / small tables (InnoDB ignores tokens < 3 chars and very common words)
    if (rows.length < 2) {
      const likes = words.slice(0, 6);
      const where = likes.map(() => '(title LIKE ? OR tags LIKE ? OR content LIKE ?)').join(' OR ');
      const params = likes.flatMap(w => [`%${w}%`, `%${w}%`, `%${w}%`]);
      const [more] = await pool.query(
        `SELECT id, title, content, priority, 0 AS score FROM knowledge
          WHERE product_id = ? AND active = 1 AND (${where})
          ORDER BY priority DESC, id LIMIT ?`, [productId, ...params, topK]);
      const seen = new Set(rows.map(r => r.id));
      for (const r of more) if (!seen.has(r.id)) rows.push(r);
      rows = rows.slice(0, topK);
    }
  }

  // 3) Always-include rows (priority >= 5), e.g. "About the product", contact info
  const [pinned] = await pool.query(
    `SELECT id, title, content, priority, 0 AS score FROM knowledge
      WHERE product_id = ? AND active = 1 AND priority >= 5 ORDER BY priority DESC, id LIMIT 3`, [productId]);
  const seen = new Set(rows.map(r => r.id));
  for (const r of pinned) if (!seen.has(r.id)) rows.push(r);

  // Trim to the context budget
  let budget = cfg.rag.maxContextChars;
  const out = [];
  for (const r of rows) {
    if (budget <= 200) break;
    const content = String(r.content).slice(0, Math.min(cfg.rag.maxChunkChars, budget));
    budget -= content.length;
    out.push({ id: r.id, title: r.title, content, score: +r.score || 0, pinned: r.priority >= 5 });
  }
  return out;
}

/** Split a long text into ~N-char parts on paragraph / sentence boundaries. */
function chunk(text, size = cfg.rag.ingestChunkChars) {
  const clean = String(text).replace(/\r\n/g, '\n').trim();
  if (clean.length <= size) return [clean];
  const paras = clean.split(/\n{2,}|(?=\n#{1,6}\s)/);
  const parts = [];
  let cur = '';
  const flush = () => { if (cur.trim()) parts.push(cur.trim()); cur = ''; };
  for (const p of paras) {
    if ((cur + '\n\n' + p).length <= size) { cur = cur ? cur + '\n\n' + p : p; continue; }
    flush();
    if (p.length <= size) { cur = p; continue; }
    // very long paragraph: split by sentences
    for (const s of p.split(/(?<=[.!?।])\s+/)) {
      if ((cur + ' ' + s).length > size) flush();
      cur = cur ? cur + ' ' + s : s;
      while (cur.length > size) { parts.push(cur.slice(0, size)); cur = cur.slice(size); }
    }
  }
  flush();
  return parts;
}

module.exports = { search, chunk, keywords };
