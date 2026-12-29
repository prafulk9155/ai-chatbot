// End-to-end test of the optional search by meaning. The server must run with EMBED_PROVIDER=custom pointing at test/mock-llm.js.
'use strict';
const BASE = process.env.BASE || 'http://localhost:8080';
const MOCK = `http://127.0.0.1:${process.env.MOCK_LLM_PORT || 9099}`;
let pass = 0, fail = 0;
const ok = (cond, name, extra = '') => { cond ? pass++ : fail++; console.log(`${cond ? '✔' : '✘'} ${name}${extra !== '' ? '  — ' + extra : ''}`); };
const adm = async (path, method = 'GET', body) => (await fetch(BASE + '/admin/api' + path, { method, headers: { Authorization: 'Bearer ' + process.env.ADMIN_TOKEN, 'Content-Type': 'application/json' }, body: body && JSON.stringify(body) })).json();
const stats = async () => (await fetch(MOCK + '/embed-stats')).json();

(async () => {
  const slug = 'meaning-' + Date.now().toString(36);
  const { publicKey } = await adm('/products', 'POST', { slug, name: 'Studyhub' });
  const ctx = async message => (await adm(`/products/${slug}/test`, 'POST', { message, contextOnly: true })).retrieved;
  const chat = async message => (await fetch(BASE + '/v1/chat', { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Product-Key': publicKey }, body: JSON.stringify({ message, stream: false }) })).json();
  const ready = async () => { for (let i = 0; i < 50; i++) { const m = (await adm(`/products/${slug}/graph`)).meaning; if (m.enabled && m.ready === m.rows) return true; await new Promise(r => setTimeout(r, 100)); } return false; };

  const before = await stats();
  const { ids } = await adm(`/products/${slug}/knowledge`, 'POST', { items: [
    { title: 'Gold membership price', content: 'Rs 499 per year.' },
    { title: 'Refund rules', content: 'Within 7 days.' },
    { title: 'Certificate', content: 'Given after ten tests.' },
  ] });
  ok(await ready(), 'rows are embedded in the background');
  const saved = await stats();
  ok(saved.embedCalls - before.embedCalls === 1 && saved.embedTexts - before.embedTexts === 3, 'all rows go in one request');

  const sure = await ctx('gold membership price');
  ok(sure[0].via === 'match' && (await stats()).embedCalls === saved.embedCalls, 'no embedding call when the words already match');
  const fees = await ctx('kharcha');
  ok(fees.length === 1 && fees[0].title === 'Gold membership price' && /^meaning/.test(fees[0].via), 'a different word with the same meaning finds the row', fees[0] && fees[0].via);
  const once = await stats();
  await ctx('Kharcha');
  ok((await stats()).embedCalls === once.embedCalls, 'a repeated question is embedded once');
  ok((await ctx('reimbursement'))[0].title === 'Refund rules', 'each question gets its own row');
  ok((await ctx('zebra crossing')).length === 0, 'unrelated questions still retrieve nothing');
  const c1 = await chat('any cashback available?'), c2 = await chat('any cashback available?');
  ok(c1.provider === 'groq' && /7 days/.test(c1.answer) && c2.provider === 'cache', 'chat answers by meaning, then from the cache');

  const s1 = await stats();
  await adm('/knowledge/' + ids[1], 'PUT', { priority: 2 }); await ready();
  ok((await stats()).embedTexts === s1.embedTexts, 'changing only the priority does not embed again');
  await adm('/knowledge/' + ids[1], 'PUT', { title: 'Diploma rules' }); await ready();
  ok((await stats()).embedTexts === s1.embedTexts + 1, 'changing the text embeds only that row');
  ok((await ctx('reimbursement')).length === 0, 'and the old meaning is gone');
  await adm('/knowledge/' + ids[0], 'PUT', { active: false });
  ok((await ctx('kharcha')).length === 0, 'switched-off rows are not found by meaning');

  await fetch(MOCK + '/embed-down/on');
  const add = await adm(`/products/${slug}/knowledge`, 'POST', { title: 'Library', content: 'Open on Sunday.' });
  const lib = await ctx('library sunday timing');
  ok(add.ok && lib[0].title === 'Library' && lib[0].via === 'match', 'saving and word search keep working when the service is down');
  const down = await stats();
  await ctx('parking'); await ctx('canteen');
  ok((await stats()).embedCalls <= down.embedCalls, 'and a failing service is left alone for a minute');
  await fetch(MOCK + '/embed-down/off');

  await adm('/products/' + slug, 'DELETE');
  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
