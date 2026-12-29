'use strict';
// Graph RAG: picks the few rows (and only the sentences) that a question needs.
//   1. seeds     FULLTEXT relevance + topics of the question found in the knowledge graph
//              + rows with a similar meaning, only if word search is not sure and embeddings are on
//   2. cut-off   rows much weaker than the best one are dropped
//   3. one hop   rows that a seed points to: a foreign key, or another row's subject named in the seed's text
//   4. focus     long rows are shortened to their relevant sentences, inside a small budget
// No LLM call is used here. Embeddings are optional (embeddings.js).
const { pool } = require('./db');
const cfg = require('./config');
const text = require('./text');
const embeddings = require('./embeddings');

const MAX_LINKED = 2;
const KEEP_RATIO = 0.35;   // keep rows scoring at least 35% of the best row
const KEEP_RATIO_NAMED = 0.7; // stricter when the question names a row ("price of Bihar Foundation"): "price" alone is not enough

async function seedScores(productId, question) {
  const words = text.keywords(question);
  const scores = new Map(); // id -> { ft, topic, named }
  const at = id => { if (!scores.has(id)) scores.set(id, { ft: 0, topic: 0, named: false }); return scores.get(id); };
  if (!words.length) return scores;

  const q = words.join(' ');
  const names = text.phrases(words.join(' '));
  const [[ft], [links], [[{ total }]]] = await Promise.all([
    pool.query(
      `SELECT id, MATCH(title, content, tags) AGAINST (? IN NATURAL LANGUAGE MODE) AS score FROM knowledge
        WHERE product_id = ? AND active = 1 AND MATCH(title, content, tags) AGAINST (? IN NATURAL LANGUAGE MODE)
        ORDER BY score DESC LIMIT 20`, [q, productId, q]),
    pool.query(
      `SELECT l.knowledge_id AS id, l.entity_id, l.weight, l.subject = 2 AND e.name LIKE '% %' AS named FROM kg_entities e
         JOIN kg_links l ON l.entity_id = e.id JOIN knowledge k ON k.id = l.knowledge_id AND k.active = 1
        WHERE e.product_id = ? AND e.name IN (?)`, [productId, names]),
    pool.query('SELECT COUNT(*) AS total FROM knowledge WHERE product_id = ? AND active = 1', [productId]),
  ]);

  const maxFt = Math.max(...ft.map(r => r.score), 1e-9);
  for (const r of ft) at(r.id).ft = r.score / maxFt;

  const df = new Map();
  for (const l of links) df.set(l.entity_id, (df.get(l.entity_id) || 0) + 1);
  // a topic that is in almost every row says little; a rare one says a lot
  for (const l of links) at(l.id).topic += l.weight * Math.log(1 + total / df.get(l.entity_id));
  for (const l of links) if (l.named) at(l.id).named = true;
  const maxTopic = Math.max(...[...scores.values()].map(s => s.topic), 1e-9);
  for (const s of scores.values()) s.topic /= maxTopic;

  // Fallback: the word only appears as the start of a longer one ("reval" -> "revaluation")
  if (!scores.size) {
    const likes = words.filter(w => w.length >= 4).slice(0, 6);
    if (likes.length) {
      const where = likes.map(() => 'title LIKE ? OR tags LIKE ? OR content LIKE ?').join(' OR ');
      const [rows] = await pool.query(
        `SELECT id, title, tags, content FROM knowledge WHERE product_id = ? AND active = 1 AND (${where}) LIMIT 30`,
        [productId, ...likes.flatMap(w => [`%${w}%`, `%${w}%`, `%${w}%`])]);
      for (const r of rows) {
        const all = text.tokens(`${r.title} ${r.tags || ''} ${r.content}`);
        const n = likes.filter(w => all.some(t => t.startsWith(w))).length;
        if (n) at(r.id).ft = n / likes.length;
      }
    }
  }
  return scores;
}

/** Word search is sure when its best row contains every word of the question. */
async function wordSearchIsSure(scores, queryStems) {
  if (!scores.size || !queryStems.length) return false;
  const total = s => s.ft + s.topic;
  const [id] = [...scores].sort((a, b) => total(b[1]) - total(a[1]))[0];
  const [[r]] = await pool.query('SELECT title, tags, content FROM knowledge WHERE id = ?', [id]);
  const own = new Set(text.stems(`${r.title} ${r.tags || ''} ${r.content}`));
  return queryStems.every(w => own.has(w));
}

/** Rows one hop away from the best rows, strongest relation first. */
async function linkedIds(productId, seeds, have) {
  const out = new Map(); // id -> reason
  const top = seeds.slice(0, 3);
  const [refs] = await pool.query(
    `SELECT g.from_id, g.to_id, g.rel, g.label FROM kg_edges g JOIN knowledge k ON k.id = g.to_id AND k.active = 1
      WHERE g.from_id IN (?) ORDER BY g.rel = 'ref' DESC`, [top.map(s => s.id)]);
  for (const r of refs) if (r.rel === 'ref' && !have.has(r.to_id)) out.set(r.to_id, r.label || 'reference');

  // "Included in the Pro plan" -> the row whose whole title or tag is "pro plan".
  // Single words and parts of a title ("mock test" of "BPSC mock tests") would link far too much.
  const own = new Set(top.flatMap(s => text.phrases(s.title, 4)));
  const named = [...new Set(top.flatMap(s => text.phrases(s.content, 4)))].filter(p => p.includes(' ') && !own.has(p)).slice(0, 3000);
  if (named.length && out.size < MAX_LINKED) {
    const [rows] = await pool.query(
      `SELECT l.knowledge_id AS id, e.name, l.weight FROM kg_entities e
         JOIN kg_links l ON l.entity_id = e.id AND l.subject = 2 JOIN knowledge k ON k.id = l.knowledge_id AND k.active = 1
        WHERE e.product_id = ? AND e.name IN (?) ORDER BY l.weight DESC, l.knowledge_id LIMIT 50`, [productId, named]);
    const df = new Map();
    for (const r of rows) df.set(r.name, (df.get(r.name) || 0) + 1);
    for (const r of rows) if (df.get(r.name) <= 2 && !have.has(r.id) && !out.has(r.id)) out.set(r.id, r.name);
  }
  // the best row is one part of a longer text: its following part may finish the thought
  for (const r of refs) if (r.rel === 'next' && r.from_id === top[0].id && !have.has(r.to_id) && !out.has(r.to_id)) out.set(r.to_id, 'next part');
  return [...out].slice(0, MAX_LINKED);
}

/**
 * @returns {Promise<Array<{id,title,content,score,pinned,via}>>}  via: 'match' | 'meaning <similarity>' | 'linked: <reason>' | 'always'
 */
async function search(productId, question, topK = cfg.rag.topK) {
  const queryStems = text.stems(question);
  const scores = await seedScores(productId, question);
  const [pinned] = await pool.query(
    `SELECT id, title, content FROM knowledge
      WHERE product_id = ? AND active = 1 AND priority >= 5 ORDER BY priority DESC, id LIMIT 3`, [productId]);

  // Words decide when they are sure. Otherwise meaning gets the larger share of the score.
  let near = new Map();
  if (cfg.embed.enabled && queryStems.length && !(await wordSearchIsSure(scores, queryStems))) near = await embeddings.nearest(productId, question);
  const topNear = Math.max(...near.values(), 1e-9);
  for (const s of scores.values()) s.words = (s.ft + s.topic) / 2 * (near.size ? 0.4 : 1);
  for (const [id, sim] of near) {
    const s = scores.get(id) || { ft: 0, topic: 0, named: false, words: 0 };
    s.near = sim; s.words += 0.6 * (sim / topNear);
    scores.set(id, s);
  }

  let seeds = [];
  if (scores.size) {
    const [rows] = await pool.query('SELECT id, title, content, priority FROM knowledge WHERE id IN (?)',
      [[...scores].sort((a, b) => b[1].words - a[1].words).slice(0, 30).map(([id]) => id)]);
    seeds = rows.map(r => ({ ...r, score: scores.get(r.id).words + r.priority * 0.02 }))
      .sort((a, b) => b.score - a.score || a.id - b.id);
    const named = id => scores.get(id).named;
    const ratio = named(seeds[0].id) ? KEEP_RATIO_NAMED : KEEP_RATIO;
    seeds = seeds.filter(r => named(r.id) || r.score >= seeds[0].score * ratio).slice(0, topK);
  }

  const out = [];
  let budget = cfg.rag.maxContextChars;
  const add = (r, limit, extra) => {
    if (budget < 120) return;
    const content = text.focus(r.content, queryStems, Math.min(limit, budget));
    budget -= content.length;
    out.push({ id: r.id, title: r.title, content, score: r.score || 0, pinned: false, ...extra });
  };
  const pinnedIds = new Set(pinned.map(r => r.id));
  const matched = new Set(seeds.map(r => r.id));
  for (const r of seeds) if (!pinnedIds.has(r.id)) add(r, cfg.rag.maxChunkChars, { via: near.has(r.id) ? `meaning ${near.get(r.id).toFixed(2)}` : 'match' });

  if (seeds.length) {
    const linked = await linkedIds(productId, seeds, new Set([...matched, ...pinnedIds]));
    if (linked.length) {
      const [rows] = await pool.query('SELECT id, title, content FROM knowledge WHERE id IN (?)', [linked.map(l => l[0])]);
      const byId = new Map(rows.map(r => [r.id, r]));
      for (const [id, why] of linked) if (byId.has(id)) add(byId.get(id), cfg.rag.linkedChars, { via: 'linked: ' + why });
    }
  }

  // Always-include rows (priority >= 5) carry key rules, so they have their own allowance and are never shortened to matches.
  for (const r of pinned) {
    out.push({ id: r.id, title: r.title, content: String(r.content).slice(0, 1800), score: 0, pinned: true, via: 'always', matched: matched.has(r.id) });
  }
  return out;
}

module.exports = { search, chunk: (t, size = cfg.rag.ingestChunkChars) => text.chunk(t, size), keywords: text.keywords };
