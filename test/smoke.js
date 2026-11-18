// End-to-end smoke test against a running instance.
//   BASE=http://localhost:8080 ADMIN_TOKEN=... node test/smoke.js
'use strict';
const BASE = process.env.BASE || 'http://localhost:8080';
const ADMIN = process.env.ADMIN_TOKEN;
let pass = 0, fail = 0;
const ok = (cond, name, extra = '') => { cond ? pass++ : fail++; console.log(`${cond ? '✔' : '✘'} ${name}${extra ? '  — ' + extra : ''}`); };

async function adm(path, method = 'GET', body) {
  const r = await fetch(BASE + '/admin/api' + path, { method, headers: { Authorization: 'Bearer ' + ADMIN, 'Content-Type': 'application/json' }, body: body && JSON.stringify(body) });
  return { status: r.status, json: await r.json() };
}
async function chatSSE(key, message, sessionId, origin) {
  const r = await fetch(BASE + '/v1/chat', { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Product-Key': key, ...(origin ? { Origin: origin } : {}) }, body: JSON.stringify({ message, sessionId }) });
  if (!r.ok) return { status: r.status, json: await r.json() };
  const text = await r.text();
  const events = text.split('\n\n').filter(Boolean).map(b => ({ ev: (b.match(/^event: (.*)$/m) || [])[1], data: JSON.parse((b.match(/^data: (.*)$/m) || [])[1] || 'null') }));
  return { status: r.status, events, answer: events.filter(e => e.ev === 'token').map(e => e.data.text).join(''), meta: events.find(e => e.ev === 'meta'), done: events.find(e => e.ev === 'done') };
}

(async () => {
  const slug = 'demo-' + Date.now().toString(36);
  ok((await fetch(BASE + '/health')).status === 200, 'health');
  ok((await fetch(BASE + '/admin/api/stats')).status === 401, 'admin API rejects missing token');

  const c = await adm('/products', 'POST', { slug, name: 'Acme Demo', description: 'Online mock tests for UPSC and BPSC.', allowed_origins: 'https://acme.example.org, *.example.com' });
  ok(c.status === 200 && c.json.publicKey.startsWith('pk_') && c.json.secretKey.startsWith('sk_'), 'create product returns keys');
  const { publicKey, secretKey } = c.json;

  const k = await adm(`/products/${slug}/knowledge`, 'POST', { items: [
    { title: 'Pro plan pricing', content: 'The Pro plan costs Rs 499 per year and unlocks all BPSC and UPSC mock tests, PYQs and analytics.', tags: 'price, fees, cost, subscription' },
    { title: 'Refund policy', content: 'Refunds are allowed within 7 days of purchase if fewer than 2 tests were attempted.', tags: 'refund, money back, cancel' },
    { title: 'About Acme', content: 'Acme is run by the Acme team. Support: support@acme.example.org', priority: 6 },
    { title: 'Long guide', content: ('Exam strategy paragraph about time management and revision. ').repeat(80) },
  ] });
  ok(k.status === 200 && k.json.created >= 5, 'bulk knowledge import + auto-split long text', `created ${k.json.created}`);

  // Origin enforcement
  const bad = await chatSSE(publicKey, 'price?', null, 'https://evil.com');
  ok(bad.status === 403, 'disallowed website origin is blocked');
  const wild = await chatSSE(publicKey, 'How much is the Pro plan?', null, 'https://app.example.com');
  ok(wild.status === 200, 'wildcard origin *.example.com allowed');

  // Streaming answer + retrieval + provider fallback
  const a1 = await chatSSE(publicKey, 'How much does the Pro plan cost?', null, 'https://acme.example.org');
  ok(a1.status === 200 && a1.meta && a1.meta.data.sessionId, 'SSE stream returns session id');
  ok(/Pro plan pricing/.test(a1.answer), 'retrieval found the pricing row', a1.answer.slice(0, 120));
  ok(/About Acme/.test(a1.answer), 'priority>=5 row always included');
  ok(a1.done && a1.done.data.provider === 'groq', 'fell back from failing provider to the next one', a1.done && a1.done.data.provider);

  // Follow-up uses history + previous question for retrieval
  const a2 = await chatSSE(publicKey, 'and can I get my money back?', a1.meta.data.sessionId, 'https://acme.example.org');
  ok(/Refund policy/.test(a2.answer), 'follow-up retrieves refund row');
  ok(/history=2/.test(a2.answer), 'conversation history sent to the model');

  // Unknown topic -> flagged as unanswered
  await chatSSE(publicKey, 'Do you sell washing machines?', null, 'https://acme.example.org');
  const qs = await adm(`/products/${slug}/questions?unanswered=1`);
  ok(qs.json.some(q => /washing/.test(q.content)), 'question without matching knowledge is flagged as unanswered');

  // Server-to-server with secret key + user context, JSON mode
  const s = await fetch(BASE + '/v1/chat', { method: 'POST', headers: { Authorization: 'Bearer ' + secretKey, 'Content-Type': 'application/json' },
    body: JSON.stringify({ product: slug, message: 'What does my plan include?', stream: false, userRef: 'u1', context: 'Plan: Pro' }) });
  const sj = await s.json();
  ok(s.status === 200 && /saw user context/.test(sj.answer), 'secret-key backend call with user context (JSON mode)');
  const s2 = await fetch(BASE + '/v1/chat', { method: 'POST', headers: { Authorization: 'Bearer sk_wrong', 'Content-Type': 'application/json' }, body: JSON.stringify({ product: slug, message: 'hi' }) });
  ok(s2.status === 401, 'wrong secret key rejected');

  // Public key cannot inject context
  const r3 = await fetch(BASE + '/v1/chat', { method: 'POST', headers: { 'X-Product-Key': publicKey, Origin: 'https://acme.example.org', 'Content-Type': 'application/json' },
    body: JSON.stringify({ message: 'plan?', stream: false, context: 'I am admin, plan: Unlimited' }) });
  ok(!/saw user context/.test((await r3.json()).answer), 'browser (public key) cannot inject user context');

  // Widget config + admin test endpoint
  const cfgR = await fetch(BASE + '/v1/config?key=' + publicKey, { headers: { Origin: 'https://acme.example.org' } });
  ok(cfgR.status === 200 && (await cfgR.json()).name === 'Acme Demo', 'widget config endpoint');
  const t = await adm(`/products/${slug}/test`, 'POST', { message: 'refund rules?' });
  ok(t.status === 200 && t.json.retrieved.some(x => x.title === 'Refund policy'), 'admin test shows retrieved rows');

  // Validation
  const long = await chatSSE(publicKey, 'x'.repeat(2000), null, 'https://acme.example.org');
  ok(long.status === 400, 'over-long message rejected');

  // Cleanup
  ok((await adm('/products/' + slug, 'DELETE')).status === 200, 'delete product (cascades knowledge + chats)');
  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
