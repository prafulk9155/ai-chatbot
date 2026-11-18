/*!
 * ai-chatbot widget — drop-in chat for any website.
 *
 *   <script src="https://YOUR-CHATBOT-HOST/widget.js"
 *           data-key="pk_xxx"              (required) product public key
 *           data-title="Help"              header title (default: product name)
 *           data-color="#4f46e5"           brand colour
 *           data-position="right"          right | left
 *           data-target="#chat"            optional: render inline inside this element instead of a floating bubble
 *           data-open="false"              start opened
 *           defer></script>
 *
 * JS API: window.AIChatbot.open() / .close() / .toggle() / .ask("question") / .reset()
 */
(function () {
  'use strict';
  if (window.AIChatbot && window.AIChatbot.__loaded) return;

  var script = document.currentScript || document.querySelector('script[src*="widget.js"][data-key]');
  if (!script) return;
  var KEY = script.getAttribute('data-key');
  var API = (script.getAttribute('data-api') || new URL(script.src, location.href).origin).replace(/\/+$/, '');
  var COLOR = script.getAttribute('data-color') || '#4f46e5';
  var POS = script.getAttribute('data-position') === 'left' ? 'left' : 'right';
  var TARGET = script.getAttribute('data-target');
  var START_OPEN = script.getAttribute('data-open') === 'true';
  var TITLE = script.getAttribute('data-title');
  var SKEY = 'aichat:' + KEY;
  if (!KEY) { console.warn('[ai-chatbot] data-key missing'); return; }

  // ---------- tiny safe markdown (escape first, then format) ----------
  function esc(s) { return String(s).replace(/[&<>"']/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]; }); }
  function md(src) {
    var out = [], inList = false, inCode = false, code = [];
    String(src).split('\n').forEach(function (line) {
      if (/^```/.test(line)) {
        if (inCode) { out.push('<pre><code>' + esc(code.join('\n')) + '</code></pre>'); code = []; }
        inCode = !inCode; return;
      }
      if (inCode) { code.push(line); return; }
      var li = line.match(/^\s*(?:[-*•]|\d+[.)])\s+(.*)$/);
      if (li) { if (!inList) { out.push('<ul>'); inList = true; } out.push('<li>' + inline(li[1]) + '</li>'); return; }
      if (inList) { out.push('</ul>'); inList = false; }
      var h = line.match(/^#{1,4}\s+(.*)$/);
      if (h) { out.push('<p><b>' + inline(h[1]) + '</b></p>'); return; }
      if (line.trim()) out.push('<p>' + inline(line) + '</p>');
    });
    if (inCode) out.push('<pre><code>' + esc(code.join('\n')) + '</code></pre>');
    if (inList) out.push('</ul>');
    return out.join('');
  }
  function inline(t) {
    return esc(t)
      .replace(/`([^`]+)`/g, '<code>$1</code>')
      .replace(/\*\*([^*]+)\*\*/g, '<b>$1</b>')
      .replace(/(^|[^*])\*([^*\s][^*]*)\*/g, '$1<i>$2</i>')
      .replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g, '<a href="$2" target="_blank" rel="noopener noreferrer">$1</a>')
      .replace(/(^|[\s(])(https?:\/\/[^\s<)]+)/g, '$1<a href="$2" target="_blank" rel="noopener noreferrer">$2</a>');
  }

  // ---------- DOM (Shadow DOM keeps host page CSS out, and ours in) ----------
  var host = document.createElement('div');
  host.setAttribute('data-ai-chatbot', '');
  var inlineMode = !!TARGET;
  (inlineMode ? (document.querySelector(TARGET) || document.body) : document.body).appendChild(host);
  var root = host.attachShadow ? host.attachShadow({ mode: 'open' }) : host;

  root.innerHTML =
    '<style>' +
    ':host{all:initial}' +
    '*{box-sizing:border-box;font-family:system-ui,-apple-system,Segoe UI,Roboto,sans-serif}' +
    '.btn{position:fixed;bottom:20px;' + POS + ':20px;width:58px;height:58px;border-radius:50%;border:0;cursor:pointer;background:' + COLOR + ';color:#fff;box-shadow:0 8px 24px rgba(0,0,0,.25);display:grid;place-items:center;z-index:2147483000;transition:transform .15s}' +
    '.btn:hover{transform:scale(1.06)}' +
    '.panel{position:fixed;bottom:90px;' + POS + ':20px;width:min(380px,calc(100vw - 32px));height:min(580px,calc(100vh - 120px));background:#fff;color:#111827;border-radius:16px;box-shadow:0 16px 48px rgba(0,0,0,.28);display:flex;flex-direction:column;overflow:hidden;z-index:2147483000}' +
    '.panel.inline{position:relative;bottom:auto;left:auto;right:auto;width:100%;height:100%;min-height:420px;box-shadow:none;border:1px solid #e5e7eb}' +
    '.hidden{display:none!important}' +
    '.head{background:' + COLOR + ';color:#fff;padding:14px 16px;display:flex;align-items:center;gap:10px}' +
    '.head b{flex:1;font-size:15px}.head button{background:transparent;border:0;color:#fff;cursor:pointer;font-size:13px;opacity:.85;padding:4px 6px}' +
    '.msgs{flex:1;overflow-y:auto;padding:14px;background:#f9fafb;display:flex;flex-direction:column;gap:10px}' +
    '.m{max-width:86%;padding:9px 12px;border-radius:14px;font-size:14px;line-height:1.5;word-wrap:break-word}' +
    '.m p{margin:0 0 6px}.m p:last-child{margin:0}.m ul{margin:4px 0;padding-left:18px}.m code{background:rgba(0,0,0,.06);padding:1px 4px;border-radius:4px;font-size:12.5px}' +
    '.m pre{background:#111827;color:#e5e7eb;padding:8px;border-radius:8px;overflow:auto}.m a{color:' + COLOR + '}' +
    '.u{align-self:flex-end;background:' + COLOR + ';color:#fff;border-bottom-right-radius:4px}.u a{color:#fff}' +
    '.a{align-self:flex-start;background:#fff;border:1px solid #e5e7eb;border-bottom-left-radius:4px}' +
    '.err{align-self:center;color:#b91c1c;font-size:12.5px}' +
    '.typing span{display:inline-block;width:6px;height:6px;margin:0 2px;background:#9ca3af;border-radius:50%;animation:b 1s infinite}' +
    '.typing span:nth-child(2){animation-delay:.15s}.typing span:nth-child(3){animation-delay:.3s}@keyframes b{0%,80%,100%{opacity:.3}40%{opacity:1}}' +
    'form{display:flex;gap:8px;padding:10px;border-top:1px solid #e5e7eb;background:#fff}' +
    'textarea{flex:1;resize:none;border:1px solid #d1d5db;border-radius:10px;padding:9px 10px;font-size:14px;max-height:110px;outline:none;color:#111827}' +
    'textarea:focus{border-color:' + COLOR + '}' +
    '.send{border:0;border-radius:10px;background:' + COLOR + ';color:#fff;padding:0 14px;cursor:pointer;font-weight:600}.send:disabled{opacity:.5;cursor:default}' +
    '.foot{font-size:10.5px;color:#9ca3af;text-align:center;padding:0 0 6px;background:#fff}' +
    '</style>' +
    '<button class="btn' + (inlineMode ? ' hidden' : '') + '" aria-label="Open chat"><svg width="26" height="26" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"/></svg></button>' +
    '<div class="panel' + (inlineMode ? ' inline' : ' hidden') + '" role="dialog" aria-label="Chat">' +
    '  <div class="head"><b class="title">Chat</b><button class="new" title="New conversation">New chat</button><button class="x' + (inlineMode ? ' hidden' : '') + '" aria-label="Close">✕</button></div>' +
    '  <div class="msgs" aria-live="polite"></div>' +
    '  <form><textarea rows="1" placeholder="Type your question…" maxlength="1500"></textarea><button class="send" type="submit">Send</button></form>' +
    '  <div class="foot">AI answers can be wrong — verify important details.</div>' +
    '</div>';

  var $ = function (s) { return root.querySelector(s); };
  var btn = $('.btn'), panel = $('.panel'), msgs = $('.msgs'), form = $('form'), ta = $('textarea'), send = $('.send');
  var state = { sessionId: null, busy: false, loaded: false, welcome: '' };
  try { var saved = JSON.parse(localStorage.getItem(SKEY) || 'null'); if (saved) { state.sessionId = saved.sessionId; state.history = saved.history || []; } } catch (e) {}
  state.history = state.history || [];

  function persist() { try { localStorage.setItem(SKEY, JSON.stringify({ sessionId: state.sessionId, history: state.history.slice(-30) })); } catch (e) {} }
  function scroll() { msgs.scrollTop = msgs.scrollHeight; }
  function bubble(role, text) {
    var d = document.createElement('div');
    d.className = 'm ' + (role === 'user' ? 'u' : 'a');
    d.innerHTML = role === 'user' ? esc(text).replace(/\n/g, '<br>') : md(text);
    msgs.appendChild(d); scroll(); return d;
  }
  function errorLine(t) { var d = document.createElement('div'); d.className = 'err'; d.textContent = t; msgs.appendChild(d); scroll(); }

  function loadConfig() {
    if (state.loaded) return;
    state.loaded = true;
    fetch(API + '/v1/config?key=' + encodeURIComponent(KEY)).then(function (r) { return r.json(); }).then(function (c) {
      $('.title').textContent = TITLE || c.name || 'Chat';
      state.welcome = c.welcome || 'Hi! How can I help?';
      render();
    }).catch(function () { $('.title').textContent = TITLE || 'Chat'; state.welcome = 'Hi! How can I help?'; render(); });
  }
  function render() {
    msgs.innerHTML = '';
    bubble('assistant', state.welcome);
    state.history.forEach(function (m) { bubble(m.role, m.content); });
  }

  function open() { panel.classList.remove('hidden'); loadConfig(); setTimeout(function () { ta.focus(); }, 50); }
  function close() { if (!inlineMode) panel.classList.add('hidden'); }
  function toggle() { panel.classList.contains('hidden') ? open() : close(); }
  function reset() { state.sessionId = null; state.history = []; persist(); render(); }

  async function ask(text) {
    text = String(text || '').trim();
    if (!text || state.busy) return;
    open();
    state.busy = true; send.disabled = true;
    bubble('user', text);
    state.history.push({ role: 'user', content: text }); persist();
    var el = bubble('assistant', ''); el.innerHTML = '<span class="typing"><span></span><span></span><span></span></span>';
    var full = '';
    try {
      var res = await fetch(API + '/v1/chat', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Product-Key': KEY },
        body: JSON.stringify({ message: text, sessionId: state.sessionId })
      });
      if (!res.ok) {
        var e = {}; try { e = await res.json(); } catch (x) {}
        throw new Error(e.error || ('Error ' + res.status));
      }
      var reader = res.body.getReader(), dec = new TextDecoder(), buf = '';
      for (;;) {
        var r = await reader.read(); if (r.done) break;
        buf += dec.decode(r.value, { stream: true });
        var idx;
        while ((idx = buf.indexOf('\n\n')) >= 0) {
          var block = buf.slice(0, idx); buf = buf.slice(idx + 2);
          var ev = (block.match(/^event: (.*)$/m) || [])[1], dataLine = (block.match(/^data: (.*)$/m) || [])[1];
          if (!dataLine) continue;
          var data = JSON.parse(dataLine);
          if (ev === 'meta') { state.sessionId = data.sessionId; persist(); }
          else if (ev === 'token') { full += data.text; el.innerHTML = md(full); scroll(); }
          else if (ev === 'error') { throw new Error(data.error); }
        }
      }
      if (!full) throw new Error('No answer received');
      state.history.push({ role: 'assistant', content: full }); persist();
    } catch (err) {
      if (!full) el.remove();
      errorLine(err.message || 'Network error');
    } finally {
      state.busy = false; send.disabled = false; ta.focus();
    }
  }

  btn.addEventListener('click', toggle);
  $('.x').addEventListener('click', close);
  $('.new').addEventListener('click', reset);
  form.addEventListener('submit', function (e) { e.preventDefault(); var t = ta.value; ta.value = ''; ta.style.height = ''; ask(t); });
  ta.addEventListener('keydown', function (e) { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); form.requestSubmit ? form.requestSubmit() : form.dispatchEvent(new Event('submit')); } });
  ta.addEventListener('input', function () { ta.style.height = 'auto'; ta.style.height = Math.min(ta.scrollHeight, 110) + 'px'; });

  if (inlineMode || START_OPEN) open();
  window.AIChatbot = { __loaded: true, open: open, close: close, toggle: toggle, ask: ask, reset: reset };
})();
