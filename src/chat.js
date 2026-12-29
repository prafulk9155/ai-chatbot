'use strict';
const crypto = require('crypto');
const { pool } = require('./db');
const cfg = require('./config');
const { search } = require('./retrieval');
const { streamChat } = require('./llm');
const graph = require('./graph');
const savings = require('./savings');
const embeddings = require('./embeddings');
const { tokens, keywords } = require('./text');

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function systemPrompt(product, chunks, serverContext) {
  const kb = chunks.length
    ? chunks.map((c, i) => `[${i + 1}] ${c.title}\n${c.content}`).join('\n\n---\n\n')
    : '(no matching knowledge found for this question)';
  return [
    `You are the helpful assistant for "${product.name}".`,
    product.description ? `About ${product.name}: ${product.description}` : '',
    `Answer ONLY using the KNOWLEDGE below${serverContext ? ' and the USER CONTEXT' : ''}. `
      + `If the answer is not there, say you don't have that information and suggest contacting support — never invent prices, dates, features, links or policies.`,
    'Be concise and friendly. Use short paragraphs or bullet points. Reply in the same language the user writes in (English, Hindi or Hinglish).',
    'Do not mention "knowledge base", "context" or source numbers in the answer.',
    product.instructions ? `Extra instructions from the product owner:\n${product.instructions}` : '',
    serverContext ? `USER CONTEXT (about the person asking, provided by the app):\n${serverContext}` : '',
    `KNOWLEDGE:\n${kb}`,
  ].filter(Boolean).join('\n\n');
}

async function getOrCreateSession(product, sessionId, { userRef, ipHash }) {
  if (sessionId && UUID_RE.test(sessionId)) {
    const [r] = await pool.query('SELECT id FROM chat_sessions WHERE id = ? AND product_id = ?', [sessionId, product.id]);
    if (r.length) {
      await pool.query('UPDATE chat_sessions SET last_at = NOW() WHERE id = ?', [sessionId]);
      return sessionId;
    }
  }
  const id = crypto.randomUUID();
  await pool.query('INSERT INTO chat_sessions (id, product_id, user_ref, ip_hash) VALUES (?,?,?,?)',
    [id, product.id, userRef || null, ipHash || null]);
  return id;
}

async function history(sessionId) {
  const n = cfg.rag.historyTurns * 2;
  const [rows] = await pool.query(
    'SELECT role, content FROM chat_messages WHERE session_id = ? ORDER BY id DESC LIMIT ?', [sessionId, n]);
  return rows.reverse().map(r => ({ role: r.role, content: String(r.content).slice(0, cfg.rag.historyChars) }));
}

// "and its price?" needs the previous question to find the right rows; "What is the refund policy?" does not,
// and adding the old topic would only pull in rows (and tokens) that are not needed.
const POINTS_BACK = new Set('it its that this these those they them their same also and more else iska iski iske uska uski uske isme usme ye yeh wo woh aur इसका इसकी उसका उसकी यह वह और'.split(' '));
function retrievalQuery(message, past) {
  const lastUser = [...past].reverse().find(m => m.role === 'user');
  if (!lastUser) return message;
  const followUp = keywords(message).length < 2 || tokens(message).some(w => POINTS_BACK.has(w));
  return followUp ? `${message} ${lastUser.content}` : message;
}

/**
 * Core chat pipeline: retrieve -> prompt -> LLM (streamed) -> store.
 * emit(event, data) is called with: 'meta' {sessionId}, 'token' {text}, 'sources' [...], 'done' {...}
 */
async function answer(product, { message, sessionId, userRef, ipHash, serverContext, signal }, emit) {
  const t0 = Date.now();
  const sid = await getOrCreateSession(product, sessionId, { userRef, ipHash });
  emit('meta', { sessionId: sid });

  const past = await history(sid);
  const saveQuestion = noContext => pool.query('INSERT INTO chat_messages (session_id, product_id, role, content, no_context) VALUES (?,?,?,?,?)',
    [sid, product.id, 'user', message, noContext ? 1 : 0]);
  const finish = async (result, sources, chunks) => {
    emit('sources', sources);
    const latency = Date.now() - t0;
    await pool.query(
      `INSERT INTO chat_messages (session_id, product_id, role, content, sources, provider, latency_ms, prompt_tokens, completion_tokens)
       VALUES (?,?,?,?,?,?,?,?,?)`,
      [sid, product.id, 'assistant', result.text, sources.map(s => s.id).join(',').slice(0, 255) || null, result.provider, latency,
        result.promptTokens || 0, result.completionTokens || 0]);
    emit('done', { sessionId: sid, provider: result.provider, model: result.model, latencyMs: latency });
    return { sessionId: sid, text: result.text, sources, provider: result.provider, latencyMs: latency, retrieved: chunks };
  };
  const withoutLlm = async (text, provider, { sources = [], noContext = false } = {}) => {
    await saveQuestion(noContext);
    emit('token', { text });
    return finish({ text, provider, model: null }, sources, []);
  };

  const greeting = savings.smallTalk(product, message);
  if (greeting) return withoutLlm(greeting, 'rule');

  const kb = await graph.state(product.id);
  if (kb.pending) { await graph.sync(product.id); embeddings.sync(product.id); }

  // Only a first question without user context has the same answer for everyone
  const cacheable = !past.length && !serverContext;
  // answers given while rows were still being embedded are not reused afterwards
  const meaning = cacheable ? await embeddings.state(product.id) : {};
  const version = savings.cacheVersion(product, `${kb.fingerprint}:${meaning.version || ''}`);
  if (cacheable) {
    const hit = await savings.getCached(product.id, message, version);
    if (hit) return withoutLlm(hit.text, 'cache', { sources: hit.sources });
  }

  const chunks = await search(product.id, retrievalQuery(message, past));
  const strong = chunks.filter(c => !c.pinned || c.matched);
  const fixed = savings.noMatchReply(product, message, { chunks, hasHistory: past.length > 0, serverContext });
  if (fixed) return withoutLlm(fixed, 'rule', { noContext: true });

  const messages = [
    { role: 'system', content: systemPrompt(product, chunks, serverContext) },
    ...past,
    { role: 'user', content: message },
  ];
  await saveQuestion(!strong.length);

  const result = await streamChat(messages, {
    model: product.model || undefined,
    signal,
    onToken: text => emit('token', { text }),
  });
  const sources = strong.map(c => ({ id: c.id, title: c.title }));
  // Unanswered questions are not cached, so they keep showing up in the "unanswered" list
  if (cacheable && strong.length && !result.partial) {
    await savings.putCached(product.id, message, version, result.text, sources).catch(e => console.warn('[cache]', e.message));
  }
  return finish(result, sources, chunks);
}

module.exports = { answer, systemPrompt, retrievalQuery };
