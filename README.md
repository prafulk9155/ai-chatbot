# ai-chatbot

One AI chatbot service for **all your products**. Each product has its own knowledge (FAQs, features,
pricing, policies) stored in MariaDB/MySQL. When a user asks something, the bot finds that product's
relevant rows and answers **only from them**, streaming the reply word by word.

- **Cerebras first, never stuck:** providers are tried in order (Cerebras → Groq → Gemini → …), with automatic fallback on rate limits or errors.
- **Any website:** one `<script>` tag gives a chat bubble, or it can render inline in your own page.
- **Any backend:** REST API with a secret key. You can pass the logged-in user's context (plan, exam, etc.).
- **Admin page:** products, knowledge (add / bulk import / edit), a test console, and *questions the bot couldn't answer*.
- **Cheap to run:** Node 22 + `mysql2` only, ~60 MB RAM. Retrieval uses MySQL FULLTEXT: no vector DB, no embedding API.

📖 **[How it works](docs/HOW-IT-WORKS.md)** · 🔌 **[Integration guide](docs/INTEGRATION.md)**

```
Website widget / your backend ──▶ /v1/chat ──▶ find product ──▶ search its knowledge (FULLTEXT)
                                                    │                     │
                                                    ▼                     ▼
                                     rate limits, origin check   top rows + history + rules
                                                                          │
                                       Cerebras ─(429/error)─▶ Groq ─▶ … ▼
                                                                  streamed answer (SSE) ──▶ user
```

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

## Deploy (Oracle micro stack)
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

Run the end-to-end test: `BASE=http://localhost:8080 ADMIN_TOKEN=… npm test`.
