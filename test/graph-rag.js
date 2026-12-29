// End-to-end test of Graph RAG, the database import and the answer cache, against a running instance.
//   BASE=http://localhost:8080 ADMIN_TOKEN=... DB_*=... node test/graph-rag.js
// The DB user must be allowed to create the throw-away database "ai_chatbot_import_test".
'use strict';
const mysql = require('mysql2/promise');
const BASE = process.env.BASE || 'http://localhost:8080';
const SRC = 'ai_chatbot_import_test';
let pass = 0, fail = 0;
const ok = (cond, name, extra = '') => { cond ? pass++ : fail++; console.log(`${cond ? '✔' : '✘'} ${name}${extra !== '' ? '  — ' + extra : ''}`); };

async function adm(path, method = 'GET', body) {
  const r = await fetch(BASE + '/admin/api' + path, { method, headers: { Authorization: 'Bearer ' + process.env.ADMIN_TOKEN, 'Content-Type': 'application/json' }, body: body && JSON.stringify(body) });
  return { status: r.status, json: await r.json() };
}

(async () => {
  const conn = { host: process.env.DB_HOST || '127.0.0.1', port: +process.env.DB_PORT || 3306, user: process.env.DB_USER, password: process.env.DB_PASSWORD };
  const db = await mysql.createConnection({ ...conn, multipleStatements: true });
  await db.query(`DROP DATABASE IF EXISTS ${SRC}; CREATE DATABASE ${SRC} CHARACTER SET utf8mb4; USE ${SRC};
    CREATE TABLE exams (id INT PRIMARY KEY, name VARCHAR(100), eligibility TEXT);
    CREATE TABLE courses (id INT PRIMARY KEY, title VARCHAR(100), exam_id INT, price_inr INT, is_free TINYINT(1), description TEXT, api_secret VARCHAR(50), contact_email VARCHAR(50), FOREIGN KEY (exam_id) REFERENCES exams(id));
    CREATE TABLE users (id INT PRIMARY KEY, name VARCHAR(50), email VARCHAR(50), password_hash VARCHAR(50));
    INSERT INTO exams VALUES (1,'BPSC','Graduates aged 20 to 37 can apply.'),(2,'UPSC','Graduates aged 21 to 32 can apply.');
    INSERT INTO courses VALUES (1,'Bihar Foundation',1,999,0,'<p>Live classes &amp; <b>notes</b>.</p>','TOPSECRET','a@example.org'),(2,'Prelims Crash',2,499,1,'Forty short tests.','TOPSECRET','a@example.org');
    INSERT INTO users VALUES (1,'Some Person','p@example.org','HASHVALUE');`);
  const filler = [];
  for (let i = 3; i < 303; i++) filler.push([i, `Topic Pack ${i}`, 2, 100 + i, 0, `Practice set number ${i} with solved questions. `.repeat(12), 'TOPSECRET', '']);
  await db.query('INSERT INTO courses VALUES ?', [filler]);

  const slug = 'graph-' + Date.now().toString(36);
  const { publicKey } = (await adm('/products', 'POST', { slug, name: 'Studyhub', description: 'Exam courses.' })).json;
  const chat = async (message, sessionId) => (await fetch(BASE + '/v1/chat', { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Product-Key': publicKey }, body: JSON.stringify({ message, sessionId, stream: false }) })).json();
  const ctx = async message => (await adm(`/products/${slug}/test`, 'POST', { message, contextOnly: true })).json;
  const connection = { ...conn, database: SRC };

  // ---- import ----
  const wrong = await adm('/import/db/tables', 'POST', { ...connection, password: 'wrong-password' });
  ok(wrong.status === 400 && !JSON.stringify(wrong.json).includes('wrong-password'), 'wrong login gives a readable error without the password', wrong.json.error);
  const list = (await adm('/import/db/tables', 'POST', connection)).json.tables;
  const courses = list.find(t => t.name === 'courses');
  ok(courses.hidden.includes('api_secret') && !courses.columns.some(c => c.name === 'api_secret'), 'secret columns are never offered');
  ok(courses.columns.find(c => c.name === 'contact_email').selected === false, 'personal columns are not selected by default');
  ok(list.find(t => t.name === 'users').selected === false, 'people tables are not selected by default');

  const tables = [{ name: 'exams', columns: ['name', 'eligibility'] }, { name: 'courses', columns: ['title', 'exam_id', 'price_inr', 'is_free', 'description', 'api_secret'] }];
  const imp = await adm(`/products/${slug}/import/db`, 'POST', { connection, tables });
  ok(imp.status === 200 && imp.json.created === 306, 'import saves every row plus one overview per table', JSON.stringify(imp.json));
  ok(imp.json.links === 302, 'foreign keys become graph links', imp.json.links);
  const all = (await adm(`/products/${slug}/knowledge?limit=1000`)).json;
  const course = (await adm('/knowledge/' + all.find(k => k.title === 'Bihar Foundation').id)).json;
  ok(!/TOPSECRET/.test(JSON.stringify(all)) && !/TOPSECRET/.test(course.content), 'a secret column is refused even when requested');
  ok(/exam: BPSC/.test(course.content) && /is free: no/.test(course.content) && /Live classes & notes/.test(course.content), 'foreign keys show names, flags are readable, HTML is removed', JSON.stringify(course.content));

  // ---- relevant context only ----
  const one = await ctx('What is the price of Bihar Foundation?');
  ok(one.retrieved[0].title === 'Bihar Foundation', 'the right row is ranked first');
  ok(one.retrieved.some(r => r.title === 'BPSC' && /^linked/.test(r.via)), 'the graph also brings the linked exam row');
  ok(!one.retrieved.some(r => /Topic Pack|Prelims/.test(r.title)), 'other courses that only share the word "price" are left out');
  const two = await ctx('Bihar Foundation vs Prelims Crash');
  ok(['Bihar Foundation', 'Prelims Crash'].every(t => two.retrieved.some(r => r.title === t && r.via === 'match')), 'a comparison brings both rows');
  ok(one.contextChars < 4100 && one.contextChars < one.knowledgeChars / 20, 'only a small part of the knowledge is sent', `${one.contextChars} of ${one.knowledgeChars} characters`);
  ok((await ctx('which courses do you have?')).retrieved.some(r => r.title === 'List of all courses'), '"which ... do you have" finds the overview row');
  ok((await ctx('policies for washing machines')).retrieved.length === 0, 'an unrelated question retrieves nothing');

  await adm(`/products/${slug}/knowledge`, 'POST', { items: [
    { title: 'रिफंड नीति', content: 'सात दिन के अंदर रिफंड मिलता है।' },
    { title: 'Gold membership', content: 'Gold membership includes the doubt desk. Billing follows the refund policy page.' },
    { title: 'Doubt desk', content: 'Teachers answer within 24 hours.' },
    { title: 'Long handbook', content: `Handbook intro.\n${'General remarks on planning. '.repeat(30)}\nThe hostel closes at 10 pm.\nExceptions need a warden letter.\n${'More general remarks. '.repeat(20)}` },
  ] });
  ok((await ctx('रिफंड कब मिलता है')).retrieved[0].title === 'रिफंड नीति', 'Hindi questions match Hindi rows');
  ok((await ctx('gold memberships')).retrieved.some(r => r.title === 'Doubt desk' && r.via === 'linked: doubt desk'), 'a row named in the text of a match is linked');
  const long = (await ctx('hostel closes when')).retrieved.find(r => /handbook/i.test(r.title));
  ok(long && /10 pm/.test(long.content) && /warden letter/.test(long.content) && long.content.length <= 1200, 'long rows are shortened, keeping the fact and its exception', long && long.content.length);

  // ---- fewer LLM calls ----
  for (let i = 0; i < 100; i++) { // with EMBED_PROVIDER set, rows are embedded in the background first
    const m = (await adm(`/products/${slug}/graph`)).json.meaning;
    if (!m.enabled || m.ready === m.rows) break;
    await new Promise(r => setTimeout(r, 100));
  }
  const q = 'What is the price of Bihar Foundation?';
  const a1 = await chat(q), a2 = await chat('what is the PRICE of bihar foundation');
  ok(a1.provider === 'groq' && a2.provider === 'cache' && a2.answer === a1.answer && a2.sources.length === a1.sources.length, 'a repeated question is answered from the cache');
  const f = await chat('and its eligibility?', a1.sessionId);
  ok(f.provider === 'groq' && /Bihar Foundation/.test(f.answer), 'a follow-up keeps its topic and is not cached');
  const other = await chat('Prelims Crash price inr', a1.sessionId);
  ok(!/\] Bihar Foundation/.test(other.answer), 'a new topic does not drag in the old one');
  ok((await chat('Hello!')).provider === 'rule' && (await chat('नमस्ते')).provider === 'rule', 'greetings do not call the LLM');
  const none = await chat('Do you repair bicycles?');
  ok(none.provider === 'rule', 'a question with no knowledge does not call the LLM', none.answer);
  ok((await adm(`/products/${slug}/questions?unanswered=1`)).json.some(x => /bicycles/.test(x.content)), 'and it is listed as unanswered');

  await adm('/knowledge/' + course.id, 'PUT', { content: 'courses: Bihar Foundation\nprice inr: 1299' });
  const a3 = await chat(q);
  ok(a3.provider === 'groq' && /1299/.test(a3.answer), 'editing knowledge expires the cached answer');
  await db.query(`INSERT INTO \`${process.env.DB_NAME || 'ai_chatbot'}\`.knowledge (product_id, title, content) SELECT id, 'Scholarship', 'Scholarships cover half the fee.' FROM \`${process.env.DB_NAME || 'ai_chatbot'}\`.products WHERE slug = ?`, [slug]);
  ok(/half the fee/.test((await chat('scholarship details')).answer), 'rows written directly in SQL are used immediately');

  // ---- import again ----
  await adm('/knowledge/' + all.find(k => k.title === 'UPSC').id, 'PUT', { priority: 3 });
  await db.query('UPDATE courses SET price_inr = 599 WHERE id = 2; DELETE FROM courses WHERE id = 302;');
  const again = (await adm(`/products/${slug}/import/db`, 'POST', { connection, tables })).json;
  ok(again.created === 0 && again.removed === 1 && again.updated === 3, 'importing again only applies the differences', JSON.stringify(again));
  ok((await adm('/knowledge/' + all.find(k => k.title === 'UPSC').id)).json.priority === 3, 'priority set by the admin survives');
  const manual = (await adm(`/products/${slug}/knowledge?q=Gold`)).json;
  ok(manual.some(k => k.title === 'Gold membership'), 'manually added rows are untouched');

  const g = (await adm(`/products/${slug}/graph`)).json;
  ok(g.topics > 0 && g.edges === 301 && g.top.length > 0, 'graph overview', `${g.rows} rows, ${g.topics} topics, ${g.links} topic links, ${g.edges} row links`);
  ok((await adm(`/products/${slug}/graph/rebuild`, 'POST')).json.rows === g.rows, 'graph can be rebuilt');
  const st = (await adm('/stats')).json;
  ok(st.saved_calls_24h >= 4 && +st.tokens_24h > 0, 'stats show saved calls and tokens', `${st.llm_calls_24h} calls, ${st.saved_calls_24h} saved`);

  await adm('/products/' + slug, 'DELETE');
  await db.query(`DROP DATABASE ${SRC}`);
  await db.end();
  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
