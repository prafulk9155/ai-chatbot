# How ai-chatbot works

## 1. The idea in one paragraph
A large language model (LLM) knows nothing about *your* products, and if you just ask it, it will make up
prices and policies. So we use **Retrieval-Augmented Generation (RAG)**: for every question we first
**retrieve** the few rows of *your* product knowledge that match it, put them in the prompt, and instruct
the model to answer **only from them**, or to say it doesn't know. The model provides the language;
your database provides the facts.

## 2. Components
```
src/
  server.js     HTTP server: routing, CORS, body limits, SSE streaming, static files
  config.js     every setting from environment variables; LLM provider presets
  db.js         MariaDB/MySQL pool + automatic schema creation
  text.js       word stemming, phrases, chunking, shortening rows to the relevant sentences
  graph.js      builds the knowledge graph from saved rows (no LLM call)
  embeddings.js optional search by meaning
  retrieval.js  Graph RAG: seeds, cut-off, one hop, focus
  savings.js    greetings, answer cache, fixed reply when nothing matches
  db-import.js  one-time import from another MySQL/MariaDB database
  chat.js       the pipeline: session → history → retrieval → prompt → LLM → save
  llm.js        OpenAI-compatible streaming client with provider fallback and cool-down
  security.js   key hashing, constant-time compare, IP hashing, rate limits, origin allowlist
  admin.js      admin API (products, knowledge, questions, test, stats)
public/
  widget.js     embeddable chat (Shadow DOM, streaming, safe Markdown)
  admin.html    admin UI
  demo.html     try the widget with any public key
deploy/install.sh   one-command install/update on a Docker Compose + Caddy server
test/smoke.js       end-to-end test
test/graph-rag.js   end-to-end test of the graph, import and cache
test/mock-llm.js    scripted LLM server, so the tests need no API key
```

## 3. Database schema
| Table | Purpose | Key columns |
|---|---|---|
| `products` | one row per product / app | `slug`, `name`, `description` (always in the prompt), `instructions` (your rules), `public_key`, `secret_key_hash` (SHA-256; the raw secret is never stored), `allowed_origins`, `model`, `active` |
| `knowledge` | the facts the bot may use | `product_id`, `title`, `content`, `tags`, `priority` (≥5 = always included), `active`, **FULLTEXT(title, content, tags)** |
| `chat_sessions` | one per conversation | UUID `id`, `product_id`, `user_ref` (from your backend), `ip_hash` (hashed, never the raw IP) |
| `chat_messages` | every question and answer | `role`, `content`, `no_context` (1 = no knowledge matched, so it shows up as "unanswered"), `provider`, `latency_ms` |
| `kg_entities`, `kg_links` | the graph: topics, and which rows are about or mention them | `subject` 0 = mentioned, 1 = part of the title or a tag, 2 = the whole title or tag |
| `kg_edges` | direct row links | `rel`: `ref` (foreign key of an imported table) or `next` (following part of a split text) |
| `knowledge_vectors` | optional embeddings, one per row | `vec` (one byte per dimension), `text_hash` (only changed text is embedded again) |
| `answer_cache` | answers to repeated questions | `question_hash`, `version` (changes on any product or knowledge edit) |

Deleting a product **cascades** to its knowledge, sessions and messages.

## 4. What happens when someone asks a question
1. **Identify the product.** The browser sends `X-Product-Key: pk_…`. A backend sends `Authorization: Bearer sk_…` plus `product: slug`,
   and the secret is hashed and compared in constant time.
2. **Check the website.** For public keys, the browser's `Origin` must match `allowed_origins`
   (exact `https://site.com` or wildcard `*.site.com`; empty means any site).
3. **Rate limits** (in memory, fixed window): per visitor IP and product (12/min, 150/day), and per product overall
   (3000/day, which protects your LLM quota). Backend calls get 10× the per-visitor limits.
4. **Session and history.** It continues the session if a valid `sessionId` was sent, otherwise creates one, and loads the last 3 turns (600 characters per message).
   Greetings and thanks get a fixed reply. A first question that was already answered since the last knowledge edit comes from `answer_cache`.
5. **Graph RAG retrieval** (`retrieval.js`), with no LLM call:
   - **Seeds:** `FULLTEXT` relevance plus the question's words and phrases found in the graph. Rare topics count more than common ones.
     The previous question is added only for follow-ups ("and its price?").
   - **Meaning** (only with `EMBED_PROVIDER`): if the best row does not contain every word of the question, the question is embedded and
     compared with the rows. Similar rows (`EMBED_MIN_SCORE`, default 0.5) get 60% of the score, words 40%.
   - **Cut-off:** rows scoring under 35% of the best row are dropped (70% when the question names a row, such as "price of Bihar Foundation").
   - **One hop:** up to 2 linked rows, through a foreign key or because a seed's text names another row's whole title or tag.
   - **Focus:** a row over 500 characters is cut to its opening, the matching sentences and the sentence after each. If a word of the
     question is missing from the text, the fact may be worded differently, so the row is kept whole (up to 1,200 characters).
   - At most 4,000 characters in total, plus up to 3 **pinned** rows (`priority ≥ 5`).
   - If nothing matches and there is no pinned row, history, user context, extra instructions or related description, a fixed
     "I don't have information" reply is sent without calling the LLM. The question still appears under *unanswered*.
6. **Prompt** (`chat.js → systemPrompt`):
   - the product's name and description
   - strict rules: answer only from the knowledge, never invent prices, dates, links or policies, and reply in the user's language
   - your per-product `instructions`
   - `USER CONTEXT` (backend calls only)
   - the numbered knowledge rows
   - then the history and the new question
7. **LLM call with fallback** (`llm.js`):
   - Providers are tried in `LLM_PROVIDERS` order through the OpenAI-compatible `/chat/completions` endpoint with `stream: true`.
   - On **429**, the provider is put on cool-down for its `Retry-After` time (default 60 s). On 5xx, 401 or 403 the cool-down is 60 s. Either way, the next provider is tried.
   - It switches provider only **before** any text has reached the user. If a stream breaks halfway, the partial answer is finished with a note, so two models' text is never mixed.
8. **Streaming to the user** as Server-Sent Events: `meta {sessionId}` → many `token {text}` → `sources [...]` → `done {provider, latencyMs}`.
   Caddy is configured with `flush_interval -1` so tokens aren't buffered.
9. **Saved:** the question (flagged `no_context` if no real knowledge matched) and the answer (with provider and latency).

### How the graph stays up to date
Saving, editing or importing a row indexes it at once. Rows written directly in SQL are noticed through `updated_at` and indexed on the
next question, and existing rows are indexed at startup after an upgrade. **Graph → Rebuild** in the admin page starts over.

### Turning on search by meaning
```
EMBED_PROVIDER=workersai
WORKERSAI_API_KEY=…
WORKERSAI_BASE_URL=https://api.cloudflare.com/client/v4/accounts/<ACCOUNT_ID>/ai/v1
```
The default model is `@cf/baai/bge-m3`, which is multilingual. `EMBED_PROVIDER=ollama` uses `bge-m3` on your own server instead, with no key.
Existing rows are embedded in the background at the next start; the **Graph** tab shows progress. If the service fails, word search
continues and the service is retried after a minute. In **Test → Show context only**, rows found this way show their similarity:
use it to adjust `EMBED_MIN_SCORE`. Row text and unsure questions are sent to the provider you choose.

## 5. The widget
- Loaded with one `<script>`. It reads its settings from `data-*` attributes.
- Renders inside a **Shadow DOM**, so your site's CSS can't break it and its CSS can't leak into your site.
- Streams tokens as they arrive. Markdown (bold, lists, code, links) is rendered **after HTML-escaping**, so the model can never inject HTML or scripts into your page.
- Keeps `sessionId` and the last 30 messages in `localStorage` per product key.
- Exposes `window.AIChatbot.{open, close, toggle, ask, reset}`.

## 6. Security summary
| Risk | Protection |
|---|---|
| Someone copies your widget to their site | `allowed_origins` check on every request |
| Someone floods the bot and burns your LLM quota | per-visitor and per-product rate limits, a 1,500-character message cap, 64 KB body cap |
| A browser pretends to be a premium user | only secret-key (server) calls may pass `context` |
| Secret key leak from the DB | only its SHA-256 hash is stored; rotate keys in the admin page |
| Admin API brute force | 64-hex `ADMIN_TOKEN`, constant-time compare; the admin page keeps it only in `sessionStorage` |
| The model makes things up | strict prompt, low temperature (0.2), and a "say you don't know" rule. The *unanswered* list shows the gaps to fill. |
| Prompt injection via your own knowledge | knowledge is written by you (admin only), and user text can't change the system prompt |
| Database import leaks data into public answers | password, token, secret and hash columns are always refused; personal columns and people tables are not selected by default; the source is opened read-only and its login is never stored |
| Privacy | visitor IPs are stored only as truncated SHA-256 hashes |

## 7. Choosing models and providers
Set in `chatbot.env`:
```
LLM_PROVIDERS=cerebras,groq,gemini
CEREBRAS_API_KEY=csk-…
GROQ_API_KEY=gsk_…
GEMINI_API_KEY=…
```
- Defaults: `cerebras: gpt-oss-120b`, `groq: llama-3.3-70b-versatile`, `gemini: gemini-2.5-flash`. Override with `<NAME>_MODEL`.
- **Reasoning models** (`gpt-oss-120b` on Cerebras) think before answering and those tokens count toward the
  limit. The Cerebras preset sends `reasoning_effort: "low"` and `max_completion_tokens: 2048`, which is fast and leaves room for the
  answer. Override per provider with `<NAME>_REASONING_EFFORT` (`low|medium|high|none`), `<NAME>_MAX_TOKENS` and `<NAME>_TEMPERATURE`.
- Free tiers and model names change often. If a model is retired, change `<NAME>_MODEL`; no code change is needed.
- `ollama` works too (e.g. on a PC exposed through Cloudflare Tunnel) as an unlimited last fallback.

## 8. Operating it
```bash
cd /opt/micro
sudo docker compose logs -f chatbot                   # logs (provider failures show as [llm] …)
sudo grep ADMIN_TOKEN chatbot.env                     # admin token
sudo nano chatbot.env && sudo docker compose up -d chatbot   # change keys/providers
docker run --rm ghcr.io/prafulk9155/ai-chatbot:latest cat /app/deploy/install.sh | sudo bash   # update to the newest image
```
**Backups:** the data lives in the `ai_chatbot` database inside the existing MariaDB, so your MariaDB backups cover it.

## 9. Limits and when to upgrade
- **Retrieval** matches words and phrases (FULLTEXT + graph). For different wording, add synonyms in `tags` or turn on search by meaning.
- **Rate limits** are in memory, so they reset on restart and assume a single instance. That's fine at this scale.
- **Resources:** about 60 MB RAM (limit 128 MB). The heavy work runs at the LLM provider.
