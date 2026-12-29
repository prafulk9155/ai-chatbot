'use strict';
// OpenAI-compatible chat client with automatic provider fallback.
// Tries providers in LLM_PROVIDERS order; moves to the next one on rate limit (429),
// server errors (5xx), auth/model errors or network failure — but only before any
// text has been streamed to the user (never mixes two providers in one answer).
const cfg = require('./config');

const cooldown = new Map(); // provider name -> timestamp until which it is skipped

function available() {
  const now = Date.now();
  const list = cfg.llm.providers.filter(p => (cooldown.get(p.name) || 0) <= now);
  return list.length ? list : cfg.llm.providers; // if all cooling down, try anyway
}

function retryAfterMs(res) {
  const ra = res.headers.get('retry-after');
  if (ra && !isNaN(+ra)) return Math.min(+ra * 1000, 10 * 60e3);
  return 60e3;
}

// Real usage when the provider reports it, otherwise the usual ~4 characters per token
function tokenCounts(messages, text, usage) {
  return {
    promptTokens: usage ? usage.prompt_tokens : Math.ceil(messages.reduce((n, m) => n + m.content.length, 0) / 4),
    completionTokens: usage && usage.completion_tokens ? usage.completion_tokens : Math.ceil(text.length / 4),
  };
}

/**
 * Stream a completion.
 * @param {Array<{role:string,content:string}>} messages
 * @param {object} opts { model?: string, onToken(text), signal }
 * @returns {Promise<{text:string, provider:string, model:string, promptTokens:number, completionTokens:number}>}
 */
async function streamChat(messages, { model, onToken = () => {}, signal } = {}) {
  const providers = available();
  if (!providers.length) throw Object.assign(new Error('No LLM provider configured (set LLM_PROVIDERS and <NAME>_API_KEY)'), { status: 503 });
  const errors = [];

  for (const p of providers) {
    const useModel = (model && p === providers[0]) ? model : p.model;
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(new Error('LLM timeout')), cfg.llm.timeoutMs);
    if (signal) signal.addEventListener('abort', () => ctl.abort(signal.reason), { once: true });
    let started = false, text = '', usage = null;
    try {
      const res = await fetch(`${p.baseUrl}/chat/completions`, {
        method: 'POST',
        signal: ctl.signal,
        headers: { 'Content-Type': 'application/json', ...(p.apiKey ? { Authorization: `Bearer ${p.apiKey}` } : {}) },
        body: JSON.stringify({
          model: useModel,
          messages,
          stream: true,
          [p.maxTokensParam]: p.maxTokens || cfg.llm.maxTokens,
          temperature: p.temperature ?? cfg.llm.temperature,
          ...(p.reasoningEffort ? { reasoning_effort: p.reasoningEffort } : {}),
        }),
      });
      if (!res.ok) {
        const body = (await res.text()).slice(0, 300);
        if (res.status === 429) cooldown.set(p.name, Date.now() + retryAfterMs(res));
        else if (res.status >= 500 || res.status === 401 || res.status === 403) cooldown.set(p.name, Date.now() + 60e3);
        throw Object.assign(new Error(`${p.name} ${res.status}: ${body}`), { status: res.status });
      }

      const reader = res.body.pipeThrough(new TextDecoderStream()).getReader();
      let buf = '';
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        buf += value;
        let i;
        while ((i = buf.indexOf('\n')) >= 0) {
          const line = buf.slice(0, i).trim(); buf = buf.slice(i + 1);
          if (!line.startsWith('data:')) continue;
          const data = line.slice(5).trim();
          if (data === '[DONE]') continue;
          let j; try { j = JSON.parse(data); } catch { continue; }
          if (j.error) throw new Error(`${p.name} stream error: ${JSON.stringify(j.error).slice(0, 200)}`);
          const u = j.usage || (j.x_groq && j.x_groq.usage);
          if (u && u.prompt_tokens) usage = u;
          const delta = j.choices && j.choices[0] && j.choices[0].delta;
          const piece = delta && typeof delta.content === 'string' ? delta.content : '';
          if (piece) { started = true; text += piece; onToken(piece); }
        }
      }
      clearTimeout(timer);
      if (!text.trim()) throw new Error(`${p.name}: empty response`);
      return { text, provider: p.name, model: useModel, ...tokenCounts(messages, text, usage) };
    } catch (e) {
      clearTimeout(timer);
      if (signal && signal.aborted) throw e;
      if (started) { // partial answer already sent: finish gracefully instead of switching provider
        return { text: text + '\n\n_(answer cut short — please ask again)_', provider: p.name, model: useModel, partial: true, ...tokenCounts(messages, text, usage) };
      }
      errors.push(e.message);
      console.warn(`[llm] ${p.name} failed: ${e.message}`);
    }
  }
  throw Object.assign(new Error('All LLM providers failed: ' + errors.join(' | ')), { status: 503 });
}

function status() {
  const now = Date.now();
  return cfg.llm.providers.map(p => ({
    name: p.name, model: p.model, baseUrl: p.baseUrl,
    coolingDownSec: Math.max(0, Math.round(((cooldown.get(p.name) || 0) - now) / 1000)),
  }));
}

module.exports = { streamChat, status };
