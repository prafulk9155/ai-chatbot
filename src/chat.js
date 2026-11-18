'use strict';
const crypto = require('crypto');
const { pool } = require('./db');
const cfg = require('./config');
const { search } = require('./retrieval');
const { streamChat } = require('./llm');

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
  return rows.reverse().map(r => ({ role: r.role, content: String(r.content).slice(0, 2000) }));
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
  // Use the previous user turn too, so follow-ups like "and its price?" still find the right rows
  const lastUser = [...past].reverse().find(m => m.role === 'user');
  const query = lastUser ? `${message} ${lastUser.content}` : message;
  const chunks = await search(product.id, query);
  const strong = chunks.filter(c => !c.pinned);

  const messages = [
    { role: 'system', content: systemPrompt(product, chunks, serverContext) },
    ...past,
    { role: 'user', content: message },
  ];

  await pool.query('INSERT INTO chat_messages (session_id, product_id, role, content, no_context) VALUES (?,?,?,?,?)',
    [sid, product.id, 'user', message, strong.length ? 0 : 1]);

  const result = await streamChat(messages, {
    model: product.model || undefined,
    signal,
    onToken: text => emit('token', { text }),
  });

  const sources = strong.map(c => ({ id: c.id, title: c.title }));
  emit('sources', sources);
  const latency = Date.now() - t0;
  await pool.query(
    'INSERT INTO chat_messages (session_id, product_id, role, content, sources, provider, latency_ms) VALUES (?,?,?,?,?,?,?)',
    [sid, product.id, 'assistant', result.text, sources.map(s => s.id).join(',').slice(0, 255) || null, result.provider, latency]);
  emit('done', { sessionId: sid, provider: result.provider, model: result.model, latencyMs: latency });
  return { sessionId: sid, text: result.text, sources, provider: result.provider, latencyMs: latency, retrieved: chunks };
}

module.exports = { answer, systemPrompt };
