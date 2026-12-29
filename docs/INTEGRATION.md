# Integration guide

Every product gets two keys when you create it in the admin page:

| Key | Looks like | Where it goes | What it can do |
|---|---|---|---|
| **Public key** | `pk_…` | Frontend (widget, browser code). Safe to expose. | Ask questions, but only from websites in the product's **Allowed websites**, and rate limited per visitor. |
| **Secret key** | `sk_…` | **Backends only** (env var). Shown once. | Ask questions from any server, with 10× rate limits, and can pass **user context**. |

`CHAT` below means your chatbot URL, e.g. `https://chat.203-0-113-10.sslip.io`.

---

## 1. Website widget (any site: HTML, React, Angular, Vue, WordPress)
```html
<script src="CHAT/widget.js"
        data-key="pk_xxx"
        data-title="Acme Help"
        data-color="#4f46e5"
        data-position="right"
        defer></script>
```
This adds a chat bubble in the bottom corner. The conversation is remembered in the browser (`localStorage`), so it
survives page reloads, and **New chat** clears it.

Options: `data-target="#el"` renders the chat inside that element instead of a floating bubble.
`data-open="true"` starts it opened, and `data-api="https://…"` sets the API URL if it differs from the script URL.

**JavaScript control:**
```js
window.AIChatbot.open();
window.AIChatbot.ask('How do I download my scorecard?');  // e.g. from a "Need help?" button
window.AIChatbot.reset();
```

### React / Next.js
```jsx
import { useEffect } from 'react';
export default function ChatWidget() {
  useEffect(() => {
    if (document.querySelector('script[data-ai-chat]')) return;
    const s = document.createElement('script');
    s.src = 'CHAT/widget.js';
    s.dataset.key = import.meta.env.VITE_CHAT_KEY;   // pk_… (public)
    s.dataset.aiChat = '1';
    s.defer = true;
    document.body.appendChild(s);
  }, []);
  return null;   // render <ChatWidget /> once, e.g. in App.jsx
}
```

### Angular
Add the `<script>` tag to `src/index.html`, or append it in `AppComponent.ngOnInit` the same way as React.

---

## 2. Your own chat UI (browser → API, streaming)
```js
const res = await fetch('CHAT/v1/chat', {
  method: 'POST',
  headers: { 'Content-Type': 'application/json', 'X-Product-Key': 'pk_xxx' },
  body: JSON.stringify({ message: 'What does the Pro plan include?', sessionId })   // sessionId optional
});
// Server-Sent Events: meta → token… → sources → done   (or error)
const reader = res.body.getReader(); const dec = new TextDecoder(); let buf = '';
for (;;) {
  const { value, done } = await reader.read(); if (done) break;
  buf += dec.decode(value, { stream: true });
  let i;
  while ((i = buf.indexOf('\n\n')) >= 0) {
    const block = buf.slice(0, i); buf = buf.slice(i + 2);
    const event = block.match(/^event: (.*)$/m)[1];
    const data = JSON.parse(block.match(/^data: (.*)$/m)[1]);
    if (event === 'meta')  sessionId = data.sessionId;      // keep for follow-up questions
    if (event === 'token') appendToAnswer(data.text);
    if (event === 'error') showError(data.error);
  }
}
```

---

## 3. From your backend (secret key + user context)
Use this when the answer should depend on **who** is asking, or to put the bot inside your existing APIs.

```bash
curl -X POST CHAT/v1/chat \
  -H "Authorization: Bearer sk_xxx" -H "Content-Type: application/json" \
  -d '{
        "product": "acme",
        "message": "Which tests can I attempt?",
        "stream": false,
        "userRef": "user-1042",
        "context": "Name: Rahul. Plan: Free (expires 2026-12-01). Target exam: BPSC 70th.",
        "sessionId": "optional-previous-session-id"
      }'
```
Response:
```json
{ "sessionId": "…", "answer": "On the Free plan you can attempt …", "sources": [{"id":12,"title":"Free plan"}], "provider": "cerebras", "latencyMs": 900 }
```

### Node / Express proxy example (keeps `sk_` on the server, adds the logged-in user)
```js
app.post('/api/assistant', requireLogin, async (req, res) => {
  const r = await fetch(process.env.CHAT_URL + '/v1/chat', {
    method: 'POST',
    headers: { Authorization: `Bearer ${process.env.CHAT_SECRET}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      product: 'acme', stream: false,
      message: req.body.message, sessionId: req.body.sessionId,
      userRef: String(req.user.id),
      context: `Plan: ${req.user.plan}. Exam: ${req.user.exam}.`,
    }),
  });
  res.status(r.status).json(await r.json());
});
```

### Python / FastAPI example
```python
import httpx, os
async def ask(message: str, user) -> dict:
    async with httpx.AsyncClient(timeout=60) as c:
        r = await c.post(f"{os.environ['CHAT_URL']}/v1/chat",
            headers={"Authorization": f"Bearer {os.environ['CHAT_SECRET']}"},
            json={"product": "acme", "message": message, "stream": False,
                  "userRef": str(user.id), "context": f"Plan: {user.plan}"})
        r.raise_for_status(); return r.json()
```

Only the secret key can send `context`. Browsers (public key) can't fake who they are.

---

## 4. Feeding product details

**Admin page → Knowledge.** Four ways:
1. **+ Add**: title, content, tags (synonyms help search: `price, fees, cost`), priority.
2. **Bulk import, Markdown**: every `## Heading` becomes one row:
   ```markdown
   ## Pro plan pricing
   The Pro plan costs ₹499/year …

   ## Refund policy
   Refunds within 7 days …
   ```
3. **Bulk import, JSON**: `[{"title":"…","content":"…","tags":"…","priority":0}, …]`
4. **Import from database** (MySQL/MariaDB): enter the login, choose tables and columns, import. Each row becomes one entry, foreign keys
   become links, and every table gets a "List of all …" entry. The login is used once and never saved, so create a read-only user for it.
   Import again after changes: only the differences are applied, and your tags and priorities are kept. Text you edited by hand in an imported
   entry is replaced by the database's text. **Do not import personal data: everything imported can appear in public answers.**

**From your own system or a script:**
```bash
curl -X POST CHAT/admin/api/products/acme/knowledge \
  -H "Authorization: Bearer $ADMIN_TOKEN" -H "Content-Type: application/json" \
  -d '{"items":[{"title":"BPSC 70th test schedule","content":"…","tags":"schedule, dates"}]}'
```
**Or directly in SQL**: insert into the `knowledge` table (see README). It's used immediately.

**Tips for good answers**
- One topic per row, written as plain facts. Long text is split automatically into ~1500-character parts.
- Put the words users actually type into `tags` (Hindi/Hinglish too: `fees, kitne paise, price`).
- Use **priority ≥ 5** for things every answer may need: About, contact, support hours.
- Check **Questions → "Only questions with no matching knowledge"** every week, and click **Add answer** on each.

---

## 5. Admin API reference (`Authorization: Bearer ADMIN_TOKEN`)
| Method & path | Body / query |
|---|---|
| `GET /admin/api/stats` | totals and provider status |
| `GET /admin/api/products` | |
| `POST /admin/api/products` | `slug, name, description?, instructions?, welcome_message?, allowed_origins?, model?` → returns keys |
| `GET / PUT / DELETE /admin/api/products/:slug` | PUT any of the fields above, plus `active` |
| `POST /admin/api/products/:slug/rotate-keys` | returns new keys |
| `GET /admin/api/products/:slug/knowledge?q=&limit=` | |
| `POST /admin/api/products/:slug/knowledge` | `{title, content, tags?, source?, priority?}` or `{items:[…]}` |
| `GET / PUT / DELETE /admin/api/knowledge/:id` | |
| `POST /admin/api/import/db/tables` | `{host, port?, user, password, database, tls?}` → tables and columns |
| `POST /admin/api/products/:slug/import/db` | `{connection: {…same}, tables: [{name, columns: […]}]}` |
| `GET /admin/api/products/:slug/graph` | graph overview |
| `POST /admin/api/products/:slug/graph/rebuild` | |
| `GET /admin/api/products/:slug/questions?unanswered=1` | recent user questions |
| `GET /admin/api/sessions/:id` | a full conversation |
| `POST /admin/api/products/:slug/test` | `{message, context?, contextOnly?}` → answer + rows used (nothing is saved). `contextOnly: true` makes no AI call |

## 6. Errors you may see
| Status | Meaning |
|---|---|
| 401 | missing or wrong key |
| 403 | the website isn't in the product's **Allowed websites** |
| 429 | too many messages (per visitor, or the product's daily cap); see `retryAfterSec` |
| 503 / SSE `error` | every AI provider is busy or failing; try again shortly |
