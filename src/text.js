'use strict';
// Shared text helpers for the knowledge graph and retrieval. Pure functions, no I/O.

const STOP = new Set(('a an and are as at be by can could do does for from had has have how i if in is it its me my of on or our please '
  + 'should so tell than that the their them then there these they this to was we what when where which who why will with would you your '
  + 'about any get give much many need want '
  + 'kya hai hain ka ki ke ko me mein se aur bhi kaise kab kahan kitna kitne kitni mujhe batao').split(' '));

// \p{M} keeps Hindi vowel signs, so Devanagari words stay whole
const tokens = s => String(s ?? '').toLowerCase().normalize('NFKC').replace(/[^\p{L}\p{M}\p{N}]+/gu, ' ').split(' ').filter(Boolean);

/** Very light plural stemming: plans -> plan, policies -> policy. */
function stem(w) {
  if (w.length > 4 && w.endsWith('ies')) return w.slice(0, -3) + 'y';
  if (w.length > 3 && w.endsWith('s') && !/(ss|us|is)$/.test(w)) return w.slice(0, -1);
  return w;
}

const isKeyword = w => w.length >= 2 && w.length <= 60 && !STOP.has(w);
const keywords = (q, max = 12) => [...new Set(tokens(q).filter(isKeyword))].slice(0, max);
const stems = s => tokens(s).filter(isKeyword).map(stem);

/** 1- to 3-word phrases of the text (stop words removed, words stemmed). */
function phrases(s, maxWords = 3) {
  const w = stems(s), out = new Set();
  for (let n = 1; n <= maxWords; n++) for (let i = 0; i + n <= w.length; i++) out.add(w.slice(i, i + n).join(' '));
  return [...out].filter(p => p.length <= 120);
}

/** Split a long text into ~N-char parts on paragraph / sentence boundaries. */
function chunk(text, size) {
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

/**
 * Shorten a row to the sentences that matter for the question.
 * Keeps the opening sentence and, for each hit, the sentence after it (conditions usually follow the fact).
 * A row that fits the limit is only shortened when its text contains every word of the question. Otherwise the
 * fact may be worded differently ("price" vs "costs"), so the whole row is kept.
 */
const SHORT = 500;
function focus(content, queryStems, limit) {
  const text = String(content).trim();
  if (text.length <= Math.min(limit, SHORT)) return text;
  const wanted = new Set(queryStems);
  if (text.length <= limit) {
    const own = new Set(stems(text));
    if (!wanted.size || [...wanted].some(w => !own.has(w))) return text;
  }
  const blocks = text.split(/\n+|(?<=[.!?।])\s+/).map(s => s.trim()).filter(Boolean);
  const hits = blocks.map((b, i) => ({ i, n: new Set(stems(b).filter(w => wanted.has(w))).size }))
    .filter(b => b.n).sort((a, b) => b.n - a.n || a.i - b.i);
  const keep = new Set();
  let used = 0;
  const add = i => {
    if (i >= blocks.length || keep.has(i) || used + blocks[i].length + 3 > limit) return;
    keep.add(i); used += blocks[i].length + 3;
  };
  add(0);
  for (const h of hits) { add(h.i); add(h.i + 1); }
  if (!hits.length) for (let i = 1; i < blocks.length && used < limit; i++) add(i);
  if (!keep.size) return text.slice(0, limit);
  const order = [...keep].sort((a, b) => a - b);
  return order.map((i, k) => (k && order[k - 1] !== i - 1 ? '… ' : '') + blocks[i]).join('\n');
}

module.exports = { tokens, stem, stems, keywords, phrases, chunk, focus };
