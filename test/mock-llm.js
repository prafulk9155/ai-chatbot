// Scripted OpenAI-compatible server for the end-to-end test.
//   /down/chat/completions  always answers 429, so the provider fallback is exercised
//   /v1/chat/completions    streams back the prompt it received, so the test can see what was retrieved
'use strict';
const http = require('http');
const PORT = process.env.MOCK_LLM_PORT || 9099;

http.createServer((req, res) => {
  let body = '';
  req.on('data', c => (body += c));
  req.on('end', () => {
    if (req.url.startsWith('/down/')) {
      res.writeHead(429, { 'Content-Type': 'application/json', 'Retry-After': '60' });
      return res.end('{"error":"rate limited"}');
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
