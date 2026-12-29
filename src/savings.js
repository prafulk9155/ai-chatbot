'use strict';
// Answers that do not need the LLM: greetings, repeated questions, and questions with nothing to answer from.
const { pool } = require('./db');
const cfg = require('./config');
const { sha256 } = require('./security');
const { stems, keywords, tokens } = require('./text');

const GREETING = /^(hi+|hey+|hello+|hii+|namaste|namaskar|good (morning|afternoon|evening)|नमस्ते|नमस्कार)( (there|team|sir|bot|ji|जी))?$/u;
const THANKS = /^(thanks?|thank you|thx|shukriya|dhanyavaa?d|धन्यवाद|शुक्रिया)( (a lot|so much|very much|ji|जी))?$/u;
const HINGLISH = new Set('kya hai hain ka ki ke ko mein se kaise kab kahan kitna kitne kitni mujhe batao chahiye karna milega nahi'.split(' '));

const plain = s => tokens(s).join(' ');

function smallTalk(product, message) {
  const m = plain(message);
  if (GREETING.test(m)) return product.welcome_message || `Hi! Ask me anything about ${product.name}.`;
  if (THANKS.test(m)) return `You're welcome! Ask me anytime about ${product.name}.`;
  return null;
}

/** Fixed reply when the product has nothing at all related to the question, or null if the LLM should still try. */
function noMatchReply(product, message, { chunks, hasHistory, serverContext }) {
  if (!cfg.save.skipNoMatch || chunks.length || hasHistory || serverContext || product.instructions) return null;
  if (!keywords(message).length) return null; // "what do you do?" can be answered from the description
  const about = new Set(stems(`${product.name} ${product.description || ''}`));
  if (stems(message).some(w => about.has(w))) return null;
  if (/\p{Script=Devanagari}/u.test(message)) return `माफ़ कीजिए, मेरे पास इसकी जानकारी नहीं है। कृपया ${product.name} की सपोर्ट टीम से संपर्क करें।`;
  if (tokens(message).filter(w => HINGLISH.has(w)).length >= 2) return `Sorry, mere paas iski jaankari nahi hai. Please ${product.name} support se contact karein.`;
  return `Sorry, I don't have information about that. Please contact ${product.name} support.`;
}

// Bump when the prompt or retrieval changes, so old answers are not reused
const PROMPT_VERSION = 2;
const cacheVersion = (product, fingerprint) =>
  sha256([PROMPT_VERSION, product.kb_version, +new Date(product.updated_at), fingerprint].join('|'));
const questionHash = message => sha256(plain(message));

async function getCached(productId, message, version) {
  if (cfg.save.cacheDays <= 0) return null;
  const key = [productId, questionHash(message), version, cfg.save.cacheDays];
  const [r] = await pool.query(
    'SELECT answer, sources FROM answer_cache WHERE product_id = ? AND question_hash = ? AND version = ? AND created_at > NOW() - INTERVAL ? DAY', key);
  if (!r.length) return null;
  await pool.query('UPDATE answer_cache SET hits = hits + 1 WHERE product_id = ? AND question_hash = ?', key.slice(0, 2));
  return { text: r[0].answer, sources: JSON.parse(r[0].sources || '[]') };
}

async function putCached(productId, message, version, answer, sources) {
  if (cfg.save.cacheDays <= 0) return;
  await pool.query('REPLACE INTO answer_cache (product_id, question_hash, version, answer, sources) VALUES (?,?,?,?,?)',
    [productId, questionHash(message), version, answer, JSON.stringify(sources)]);
}

async function pruneCache() {
  await pool.query('DELETE FROM answer_cache WHERE created_at < NOW() - INTERVAL ? DAY', [Math.max(cfg.save.cacheDays, 0)]);
}

module.exports = { smallTalk, noMatchReply, cacheVersion, getCached, putCached, pruneCache };
