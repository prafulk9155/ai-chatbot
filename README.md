# ai-chatbot

[![CI](https://github.com/prafulk9155/ai-chatbot/actions/workflows/ci.yml/badge.svg)](https://github.com/prafulk9155/ai-chatbot/actions/workflows/ci.yml)

One AI chatbot service for **all your products**. Each product has its own knowledge (FAQs, features,
pricing, policies) stored in MariaDB/MySQL. When a user asks something, the bot finds that product's
relevant rows and answers **only from them**, streaming the reply word by word.

- **Graph RAG, small prompts:** saving knowledge builds a graph of topics and row links without using the AI key. Each question gets only the rows and sentences it needs.
- **Search by meaning (optional):** with `EMBED_PROVIDER` set, "fees" also finds "price". Each row is embedded once, and a question only when word search is not sure.
- **Import from a database, once:** connect a MySQL/MariaDB database in the admin page, choose tables and columns, and they become knowledge. The login is never saved.
- **Fewer AI calls:** repeated questions, greetings and questions with no matching knowledge are answered without the LLM.

- **Cerebras first, never stuck:** providers are tried in order (Cerebras → Groq → Gemini → …), with automatic fallback on rate limits or errors.
- **Any website:** one `<script>` tag gives a chat bubble, or it can render inline in your own page.
- **Any backend:** REST API with a secret key. You can pass the logged-in user's context (plan, exam, etc.).
- **Admin page:** products, knowledge (add / bulk import / edit), a test console, and *questions the bot couldn't answer*.
- **Cheap to run:** Node 22 + `mysql2` only, ~60 MB RAM. Retrieval uses MySQL FULLTEXT plus a graph in ordinary tables: no vector DB, and embeddings are optional.

📖 **[How it works](docs/HOW-IT-WORKS.md)** · 🔌 **[Integration guide](docs/INTEGRATION.md)**

```
Website widget / your backend ──▶ /v1/chat ──▶ find product ──▶ search its knowledge (FULLTEXT + graph)
                                                    │                     │
                                                    ▼                     ▼
                                     rate limits, origin check   top rows + history + rules
                                                                          │
                                       Cerebras ─(429/error)─▶ Groq ─▶ … ▼
                                                                  streamed answer (SSE) ──▶ user
```

## Preview

The chat widget on a sample website:

![The widget answers questions about pricing and refunds](docs/images/widget.png)

| Admin: knowledge | Admin: test console, with the rows used for the answer |
| --- | --- |
| ![Knowledge rows of a product](docs/images/admin-knowledge.png) | ![Test console](docs/images/admin-test.png) |

"Acme Notes" is a made-up product, and the replies in these screenshots come from a scripted test model.

## Quick start (local)
```bash
cp .env.example .env            # set DB_*, ADMIN_TOKEN, CEREBRAS_API_KEY
npm install
npm start                       # creates tables automatically
open http://localhost:8080/admin
```
1. **Admin → + New** product (slug `acme`). Copy the keys it shows.
2. **Knowledge → Bulk import** your product details (Markdown sections or JSON).
3. **Test** tab: ask questions and see which rows were used.
4. **Integrate** tab: copy the widget snippet into your site.

## Deploy (Docker Compose + Caddy)
For a server that already runs MariaDB (service `mysql`) and Caddy with Docker Compose in `/opt/micro`:
```bash
docker run --rm ghcr.io/prafulk9155/ai-chatbot:latest cat /app/deploy/install.sh | sudo bash
```
It creates the `ai_chatbot` DB and user in the existing MariaDB, writes `/opt/micro/chatbot.env`, adds the
`chatbot` service and the Caddy site `chat.<ip>.sslip.io`, and starts everything. Re-run it to update.
Every push to `main` builds a new image (GitHub Actions → GHCR).

## Adding product knowledge directly in SQL
```sql
INSERT INTO knowledge (product_id, title, content, tags, priority)
VALUES ((SELECT id FROM products WHERE slug='acme'),
        'Pro plan pricing', 'The Pro plan costs ₹499/year and includes …', 'price, fees, cost', 0);
```
Write **one topic per row** (short, focused rows retrieve best). `priority >= 5` means the row is always sent to the AI;
use it for "About us", contact details and key rules.

## API summary
| Endpoint | Auth | Purpose |
|---|---|---|
| `POST /v1/chat` | `X-Product-Key: pk_…` (browser) or `Authorization: Bearer sk_…` + `product` (server) | Ask a question; SSE stream or `stream:false` JSON |
| `GET /v1/config?key=pk_…` | public | Widget title and welcome text |
| `/admin/api/*` | `Authorization: Bearer ADMIN_TOKEN` | Products, knowledge, questions, test, stats |
| `GET /health` | none | Liveness + DB status |

## Tests
The end-to-end test runs against a real MariaDB and a scripted LLM server, so it needs no API key:
```bash
npm run mock:llm &          # first provider always fails, second one answers
LLM_PROVIDERS=cerebras,groq CEREBRAS_API_KEY=x GROQ_API_KEY=x \
CEREBRAS_BASE_URL=http://127.0.0.1:9099/down GROQ_BASE_URL=http://127.0.0.1:9099/v1 \
EMBED_PROVIDER=custom EMBED_BASE_URL=http://127.0.0.1:9099/v1 EMBED_API_KEY=x EMBED_MODEL=mock \
ADMIN_TOKEN=local-test-admin-token-0123456789 npm start &   # plus your DB_* settings
ADMIN_TOKEN=local-test-admin-token-0123456789 npm test   # with the same DB_*; the user must be allowed to create a test database
```

## Known limits
- Without `EMBED_PROVIDER`, retrieval matches words, not meaning, so synonyms need `tags`.
- Database import reads MySQL and MariaDB only, up to 2,000 rows per table (`IMPORT_ROWS_PER_TABLE`).
- Rate limits and provider cool-downs are in memory: run one instance.

## License
[MIT](LICENSE)
