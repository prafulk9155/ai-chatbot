// Scripted OpenAI-compatible server for the end-to-end test.
//   /down/chat/completions  always answers 429, so the provider fallback is exercised
//   /v1/chat/completions    streams back the prompt it received, so the test can see what was retrieved
'use strict';
//   /v1/embeddings          fake "meaning": words of one group share a dimension, other words get their own
const http = require('http');
const PORT = process.env.MOCK_LLM_PORT || 9099;

const GROUPS = [['price', 'cost', 'fees', 'charges', 'kharcha'], ['refund', 'cashback', 'reimbursement'], ['certificate', 'diploma']];
let embedCalls = 0, embedTexts = 0, embedDown = false;
function embed(text) {
  const v = new Array(256).fill(0);
  for (const w of new Set(text.toLowerCase().split(/[^\p{L}\p{M}\p{N}]+/u).filter(Boolean))) {
    const g = GROUPS.findIndex(x => x.includes(w));
    if (g >= 0) v[g] += 5; else v[10 + [...w].reduce((h, c) => (h * 31 + c.codePointAt(0)) % 246, 7)] += 0.5;
  }
  return v;
}

http.createServer((req, res) => {
  let body = '';
  req.on('data', c => (body += c));
  req.on('end', () => {
    if (req.url.startsWith('/down/')) {
      res.writeHead(429, { 'Content-Type': 'application/json', 'Retry-After': '60' });
      return res.end('{"error":"rate limited"}');
    }
    if (req.url === '/embed-stats') return res.end(JSON.stringify({ embedCalls, embedTexts }));
    if (req.url.startsWith('/embed-down/')) { embedDown = req.url.endsWith('/on'); return res.end('{}'); }
    if (req.url === '/v1/embeddings') {
      const { input } = JSON.parse(body);
      embedCalls++; embedTexts += input.length;
      if (embedDown) { res.writeHead(500); return res.end('down'); }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ data: input.map((t, index) => ({ index, embedding: embed(t) })) }));
    }
    const { messages } = JSON.parse(body);
    const system = messages[0].content;
    const history = messages.length - 2; // without the system prompt and the new question
    const knowledge = system.split('KNOWLEDGE:\n')[1] || '';
    const context = system.includes('USER CONTEXT (') ? 'saw user context' : '';
    const answer = `history=${history} ${context} ${knowledge}`;
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    for (let i = 0; i < answer.length; i += 40) {
      res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: answer.slice(i, i + 40) } }] })}\n\n`);
    }
    res.end('data: [DONE]\n\n');
  });
}).listen(PORT, '127.0.0.1', () => console.log(`mock LLM on :${PORT}`));
