'use strict';
// All configuration comes from environment variables (see .env.example).

const env = process.env;
const int = (v, d) => (v === undefined || v === '' ? d : parseInt(v, 10));

// OpenAI-compatible providers. Order = fallback order (LLM_PROVIDERS).
// Each needs <NAME>_API_KEY; <NAME>_MODEL / <NAME>_BASE_URL override the defaults.
const PRESETS = {
  cerebras:   { baseUrl: 'https://api.cerebras.ai/v1',                                model: 'gpt-oss-120b', reasoningEffort: 'low', maxTokensParam: 'max_completion_tokens' },
  groq:       { baseUrl: 'https://api.groq.com/openai/v1',                            model: 'llama-3.3-70b-versatile' },
  gemini:     { baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai',   model: 'gemini-2.5-flash' },
  openrouter: { baseUrl: 'https://openrouter.ai/api/v1',                              model: 'meta-llama/llama-3.3-70b-instruct:free' },
  workersai:  { baseUrl: '', model: '@cf/meta/llama-3.3-70b-instruct-fp8-fast' }, // needs WORKERSAI_BASE_URL with your account id
  ollama:     { baseUrl: 'http://localhost:11434/v1',                                 model: 'qwen2.5:3b', noKey: true },
  custom:     { baseUrl: '', model: '' },
};

function providers() {
  const names = (env.LLM_PROVIDERS || 'cerebras').split(',').map(s => s.trim().toLowerCase()).filter(Boolean);
  return names.map(name => {
    const p = PRESETS[name] || PRESETS.custom;
    const up = name.toUpperCase();
    return {
      name,
      baseUrl: (env[`${up}_BASE_URL`] || p.baseUrl || '').replace(/\/+$/, ''),
      apiKey: env[`${up}_API_KEY`] || '',
      model: env[`${up}_MODEL`] || p.model,
      noKey: !!p.noKey,
      // reasoning models (gpt-oss, qwen-3 thinking…): low effort = faster, leaves tokens for the answer. Set to "none" to omit.
      reasoningEffort: (env[`${up}_REASONING_EFFORT`] ?? p.reasoningEffort ?? '').replace(/^none$/, ''),
      maxTokens: env[`${up}_MAX_TOKENS`] ? parseInt(env[`${up}_MAX_TOKENS`], 10) : null,
      maxTokensParam: env[`${up}_MAX_TOKENS_PARAM`] || p.maxTokensParam || 'max_tokens',
      temperature: env[`${up}_TEMPERATURE`] !== undefined ? parseFloat(env[`${up}_TEMPERATURE`]) : null,
    };
  }).filter(p => p.baseUrl && p.model && (p.apiKey || p.noKey));
}

// Optional search by meaning (EMBED_PROVIDER). Reuses the provider's <NAME>_API_KEY and <NAME>_BASE_URL.
const EMBED_MODELS = { workersai: '@cf/baai/bge-m3', ollama: 'bge-m3' };
function embedding() {
  const name = (env.EMBED_PROVIDER || '').trim().toLowerCase();
  const p = PRESETS[name] || PRESETS.custom;
  const up = name.toUpperCase();
  const c = {
    provider: name,
    baseUrl: (env.EMBED_BASE_URL || env[`${up}_BASE_URL`] || p.baseUrl || '').replace(/\/+$/, ''),
    apiKey: env.EMBED_API_KEY || env[`${up}_API_KEY`] || '',
    model: env.EMBED_MODEL || EMBED_MODELS[name] || '',
    minScore: parseFloat(env.EMBED_MIN_SCORE || '0.5'),
    timeoutMs: int(env.EMBED_TIMEOUT_MS, 4000),
  };
  c.enabled = !!(name && c.baseUrl && c.model && (c.apiKey || p.noKey));
  return c;
}

module.exports = {
  port: int(env.PORT, 8080),
  publicUrl: (env.PUBLIC_URL || '').replace(/\/+$/, ''),
  adminToken: env.ADMIN_TOKEN || '',
  trustProxy: (env.TRUST_PROXY || 'true') === 'true',

  db: {
    host: env.DB_HOST || '127.0.0.1',
    port: int(env.DB_PORT, 3306),
    user: env.DB_USER || 'chatbot',
    password: env.DB_PASSWORD || '',
    database: env.DB_NAME || 'ai_chatbot',
  },

  llm: {
    providers: providers(),
    maxTokens: int(env.LLM_MAX_TOKENS, 2048), // includes reasoning tokens on reasoning models
    temperature: parseFloat(env.LLM_TEMPERATURE || '0.2'),
    timeoutMs: int(env.LLM_TIMEOUT_MS, 30000),
  },

  embed: embedding(),

  rag: {
    topK: int(env.RAG_TOP_K, 6),
    maxChunkChars: int(env.RAG_MAX_CHUNK_CHARS, 1200),   // one matching row
    linkedChars: int(env.RAG_LINKED_CHARS, 500),         // one row reached through the graph
    maxContextChars: int(env.RAG_MAX_CONTEXT_CHARS, 4000), // all of them together (always-on rows come on top)
    historyTurns: int(env.CHAT_HISTORY_TURNS, 3),
    historyChars: int(env.CHAT_HISTORY_CHARS, 600),      // per old message
    ingestChunkChars: int(env.INGEST_CHUNK_CHARS, 1500),
  },

  save: {
    cacheDays: int(env.ANSWER_CACHE_DAYS, 7),            // 0 = off
    skipNoMatch: (env.SKIP_LLM_WHEN_NO_MATCH || 'true') === 'true',
  },

  dbImport: {
    rowsPerTable: int(env.IMPORT_ROWS_PER_TABLE, 2000),
    timeoutMs: int(env.IMPORT_TIMEOUT_MS, 20000),
  },

  limits: {
    perMinute: int(env.RATE_PER_MINUTE, 12),     // per visitor IP + product
    perDay: int(env.RATE_PER_DAY, 150),          // per visitor IP + product
    productPerDay: int(env.RATE_PRODUCT_PER_DAY, 3000), // whole product, protects the LLM quota
    maxMessageChars: int(env.MAX_MESSAGE_CHARS, 1500),
    maxContextChars: int(env.MAX_SERVER_CONTEXT_CHARS, 4000),
  },

  PRESETS,
};
