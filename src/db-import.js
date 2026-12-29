'use strict';
// One-time import: reads chosen tables of another MySQL/MariaDB database and saves them as knowledge rows.
// Credentials are used for the request only. They are never stored or logged, and the source is opened read-only.
// Running the import again updates changed rows, adds new ones and removes deleted ones, without duplicates.
const crypto = require('crypto');
const mysql = require('mysql2/promise');
const { pool } = require('./db');
const cfg = require('./config');
const { chunk } = require('./text');

const bad = (msg, status = 400) => Object.assign(new Error(msg), { status });
const snake = s => String(s).replace(/([a-z0-9])([A-Z])/g, '$1_$2').toLowerCase();
const words = s => snake(s).split(/[^a-z0-9]+/).filter(Boolean);
const label = s => words(s).join(' ');

// The bot is public, so credentials are never imported and personal data is not selected by default.
const has = (name, list) => { const w = words(name); return list.some(x => w.includes(x)) || list.some(x => x.length > 5 && w.join('').includes(x)); };
const isBlocked = n => has(n, ['password', 'passwd', 'pwd', 'passcode', 'secret', 'token', 'otp', 'hash', 'salt', 'cvv', 'pin', 'apikey', 'privatekey', 'accesskey', 'credential', 'credentials']);
const isPersonal = n => has(n, ['email', 'phone', 'mobile', 'whatsapp', 'address', 'dob', 'birth', 'aadhaar', 'aadhar', 'pan', 'gstin', 'ssn', 'upi', 'bank', 'account', 'ifsc', 'card', 'ip', 'device', 'session', 'latitude', 'longitude']);
const isPeopleTable = n => has(n, ['user', 'users', 'customer', 'customers', 'student', 'students', 'admin', 'admins', 'employee', 'employees', 'order', 'orders', 'payment', 'payments', 'transaction', 'transactions', 'session', 'sessions', 'log', 'logs', 'message', 'messages', 'notification', 'notifications', 'migration', 'migrations']);
const isReadable = type => !/blob|binary|geometry|point|polygon|linestring|^bit$/i.test(type);
const TITLE_NAMES = ['title', 'name', 'question', 'heading', 'subject', 'topic', 'label', 'plan'];

async function connect(c) {
  const conn = c || {};
  for (const f of ['host', 'user', 'database']) if (!String(conn[f] || '').trim()) throw bad(`${f} is required`);
  try {
    const db = await mysql.createConnection({
      host: String(conn.host).trim(), port: parseInt(conn.port, 10) || 3306,
      user: String(conn.user).trim(), password: String(conn.password || ''), database: String(conn.database).trim(),
      ...(conn.tls ? { ssl: { minVersion: 'TLSv1.2' } } : {}),
      connectTimeout: 10000, charset: 'utf8mb4', dateStrings: true, supportBigNumbers: true, bigNumberStrings: true,
    });
    db.on('error', () => {}); // a dropped source connection must not stop the chatbot
    return db;
  } catch (e) { throw bad(`Could not connect: ${e.code || ''} ${e.sqlMessage || e.message}`.trim()); }
}

/** Runs fn with a read-only connection and turns database errors into readable 400s. */
async function withSource(connection, fn) {
  const db = await connect(connection);
  const q = async (sql, params) => (await db.query({ sql, timeout: cfg.dbImport.timeoutMs }, params))[0];
  try {
    await q('START TRANSACTION READ ONLY');
    return await fn(q);
  } catch (e) {
    if (e.status) throw e;
    throw bad(`Reading the database failed: ${e.sqlMessage || e.message}`);
  } finally { db.destroy(); }
}

async function describe(q) {
  const tables = await q(
    `SELECT TABLE_NAME AS name, TABLE_ROWS AS approx_rows FROM information_schema.TABLES
      WHERE TABLE_SCHEMA = DATABASE() AND TABLE_TYPE IN ('BASE TABLE', 'VIEW') ORDER BY TABLE_NAME LIMIT 500`);
  const cols = await q(
    `SELECT TABLE_NAME AS tbl, COLUMN_NAME AS name, DATA_TYPE AS type, COLUMN_KEY AS ckey FROM information_schema.COLUMNS
      WHERE TABLE_SCHEMA = DATABASE() ORDER BY TABLE_NAME, ORDINAL_POSITION`);
  const fks = await q(
    `SELECT CONSTRAINT_NAME AS cname, TABLE_NAME AS tbl, COLUMN_NAME AS col, REFERENCED_TABLE_NAME AS ref_tbl, REFERENCED_COLUMN_NAME AS ref_col
       FROM information_schema.KEY_COLUMN_USAGE
      WHERE TABLE_SCHEMA = DATABASE() AND REFERENCED_TABLE_SCHEMA = DATABASE() AND REFERENCED_TABLE_NAME IS NOT NULL`);
  return tables.map(t => {
    const columns = cols.filter(c => c.tbl === t.name);
    // multi-column keys are skipped: one of their columns alone does not identify the target row
    const mine = fks.filter(f => f.tbl === t.name);
    const keys = mine.filter(f => mine.filter(x => x.cname === f.cname).length === 1);
    return { name: t.name, rows: +t.approx_rows || 0, columns, fks: keys, pk: columns.filter(c => c.ckey === 'PRI').map(c => c.name) };
  });
}

async function listTables(connection) {
  return withSource(connection, async q => ({
    tables: (await describe(q)).map(t => {
      const people = isPeopleTable(t.name);
      const columns = t.columns.filter(c => isReadable(c.type) && !isBlocked(c.name)).map(c => ({
        name: c.name, type: c.type, personal: isPersonal(c.name),
        selected: !isPersonal(c.name) && !(t.pk.includes(c.name) && !t.fks.some(f => f.col === c.name))
          && !/^(created|updated|deleted)_?(at|on|date|by)$/.test(snake(c.name)),
      }));
      return { name: t.name, rows: t.rows, selected: !people && t.rows > 0, people, columns,
        hidden: t.columns.filter(c => isBlocked(c.name)).map(c => c.name), links: t.fks.map(f => ({ column: f.col, table: f.ref_tbl })) };
    }),
  }));
}

const clean = v => {
  if (v == null) return '';
  if (typeof v === 'object') return Buffer.isBuffer(v) ? '' : JSON.stringify(v);
  let s = String(v);
  if (/<\/?[a-z][^>]*>/i.test(s)) {
    s = s.replace(/<(script|style)[\s\S]*?<\/\1>/gi, ' ').replace(/<(br|\/p|\/li|\/div|\/h\d|\/tr)\b[^>]*>/gi, '\n').replace(/<[^>]+>/g, ' ');
  }
  return s.replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'")
    .replace(/[ \t]+/g, ' ').replace(/\s*\n\s*/g, '\n').trim();
};
const show = (name, v) => (/^(is|has|can)_/.test(snake(name)) && (v === '0' || v === '1') ? (v === '1' ? 'yes' : 'no') : v);

/** Turns the selected tables into knowledge items: [{ref, title, content, tags, source, links: [{ref, label}]}] */
async function readItems(q, database, picked) {
  if (!Array.isArray(picked) || !picked.length) throw bad('Choose at least one table');
  const all = new Map((await describe(q)).map(t => [t.name, t]));
  const tables = picked.map(p => {
    const t = all.get(String(p && p.name));
    if (!t) throw bad(`Table not found: ${p && p.name}`);
    const wanted = new Set(Array.isArray(p.columns) ? p.columns.map(String) : []);
    const cols = t.columns.filter(c => wanted.has(c.name) && isReadable(c.type) && !isBlocked(c.name)).map(c => c.name);
    if (!cols.length) throw bad(`Choose at least one column of ${t.name}`);
    return { ...t, cols, titleCol: TITLE_NAMES.map(n => cols.find(c => snake(c) === n)).find(Boolean)
      || cols.find(c => TITLE_NAMES.some(n => words(c).includes(n)) && !t.fks.some(f => f.col === c)) };
  });
  const byName = new Map(tables.map(t => [t.name, t]));
  const prefix = t => `db:${database}.${t.name}:`;
  const shortRef = (t, key) => {
    const ref = prefix(t) + key;
    return ref.length <= 175 ? ref : `${ref.slice(0, 130)}~${crypto.createHash('sha256').update(ref).digest('hex').slice(0, 24)}`;
  };

  for (const t of tables) {
    // keys are read to connect rows, even when the admin did not select them as content
    const refCols = tables.flatMap(o => o.fks.filter(f => f.ref_tbl === t.name).map(f => f.ref_col));
    const need = [...new Set([...t.cols, ...t.pk, ...t.fks.filter(f => byName.has(f.ref_tbl)).map(f => f.col), ...refCols])];
    const rows = await q(`SELECT ?? FROM ??${t.pk.length ? ' ORDER BY ??' : ''} LIMIT ?`,
      [need, t.name, ...(t.pk.length ? [t.pk] : []), cfg.dbImport.rowsPerTable + 1]);
    t.truncated = rows.length > cfg.dbImport.rowsPerTable;
    t.data = rows.slice(0, cfg.dbImport.rowsPerTable).map(r => {
      const key = t.pk.length ? t.pk.map(c => r[c]).join('-') : crypto.createHash('sha256').update(JSON.stringify(r)).digest('hex').slice(0, 24);
      const title = t.titleCol ? clean(r[t.titleCol]).replace(/\s+/g, ' ').slice(0, 200) : '';
      return { r, ref: shortRef(t, key), title };
    });
    t.lookup = new Map(refCols.map(c => [c, new Map(t.data.map(d => [String(d.r[c]), d]))]));
  }

  const items = [];
  for (const t of tables) {
    const kind = label(t.name);
    for (const d of t.data) {
      const lines = [], links = [];
      for (const f of t.fks) {
        const target = byName.has(f.ref_tbl) && byName.get(f.ref_tbl).lookup.get(f.ref_col).get(String(d.r[f.col]));
        if (!target || target === d) continue;
        links.push({ ref: target.ref, label: label(f.ref_tbl) });
        if (target.title) lines.push(`${label(f.col).replace(/ id$/, '')}: ${target.title}`);
      }
      const names = lines.length ? lines.map(l => l.slice(l.indexOf(': ') + 2)).join(', ') : '';
      for (const c of t.cols) {
        if (c === t.titleCol || (t.fks.some(f => f.col === c) && links.length)) continue;
        const v = clean(d.r[c]);
        if (v) lines.push(`${label(c)}: ${show(c, v)}`);
      }
      if (!lines.length && !d.title) continue;
      const title = (d.title || (names ? `${kind}: ${names}` : `${kind} ${t.pk.map(c => d.r[c]).join('-')}`)).trim();
      items.push({ ref: d.ref, title, content: [`${kind}: ${title}`, ...lines].join('\n'), tags: kind, source: `${database}.${t.name}`, links });
    }
    // one overview row per table answers "which courses do you have?" without sending every row
    const titled = t.data.filter(d => d.title);
    if (titled.length > 1) {
      let list = '', n = 0;
      for (const d of titled) { if (list.length + d.title.length > 1100) break; list += `\n- ${d.title}`; n++; }
      const count = t.truncated ? `more than ${cfg.dbImport.rowsPerTable}` : t.data.length;
      items.push({ ref: shortRef(t, '#list'), title: `List of all ${kind}`, tags: `${kind}, list, all, available, total, how many`, source: `${database}.${t.name}`, links: [],
        content: `Total ${kind}: ${count}${n < titled.length ? `. First ${n}:` : ':'}${list}` });
    }
  }
  return { items, tables: tables.map(t => ({ name: t.name, prefix: prefix(t), rows: t.data.length, truncated: t.truncated })) };
}

async function save(productId, items, tables) {
  const db = await pool.getConnection();
  const count = { created: 0, updated: 0, unchanged: 0, removed: 0 };
  try {
    await db.beginTransaction();
    const old = new Map();
    for (const t of tables) {
      const [rows] = await db.query('SELECT id, source_ref, title, content, tags FROM knowledge WHERE product_id = ? AND LEFT(source_ref, ?) = ?',
        [productId, t.prefix.length, t.prefix]);
      for (const r of rows) old.set(r.source_ref, r);
    }
    const firstId = new Map(), allIds = [], seen = new Set(), edges = [];
    for (const it of items) {
      if (seen.has(it.ref)) continue; // identical rows of a table without a primary key
      const parts = chunk(it.content, cfg.rag.ingestChunkChars);
      let prev = 0;
      for (let i = 0; i < parts.length; i++) {
        const ref = i ? `${it.ref}#p${i + 1}` : it.ref;
        const title = (parts.length > 1 ? `${it.title.slice(0, 230)} (part ${i + 1}/${parts.length})` : it.title).slice(0, 255);
        const had = old.get(ref);
        let id;
        if (!had) {
          const [r] = await db.query('INSERT INTO knowledge (product_id, title, content, tags, source, source_ref) VALUES (?,?,?,?,?,?)',
            [productId, title, parts[i], it.tags.slice(0, 500), it.source.slice(0, 255), ref]);
          id = r.insertId; count.created++;
        } else {
          id = had.id;
          // tags, priority and on/off set by the admin survive a re-import
          if (had.title !== title || had.content !== parts[i]) {
            await db.query('UPDATE knowledge SET title = ?, content = ?, indexed_at = NULL WHERE id = ?', [title, parts[i], id]);
            await db.query('UPDATE knowledge_vectors SET source_at = NULL WHERE knowledge_id = ?', [id]);
            count.updated++;
          } else count.unchanged++;
        }
        seen.add(ref); allIds.push(id);
        if (i) edges.push([prev, id, 'next', null]); else firstId.set(it.ref, id);
        prev = id;
      }
    }
    for (const it of items) for (const l of it.links) if (firstId.has(l.ref)) edges.push([firstId.get(it.ref), firstId.get(l.ref), 'ref', l.label.slice(0, 120)]);
    // rows deleted in the source go away too, unless only the first part of a big table was read
    const partial = tables.filter(t => t.truncated).map(t => t.prefix);
    const gone = [...old.values()].filter(r => !seen.has(r.source_ref) && !partial.some(p => r.source_ref.startsWith(p))).map(r => r.id);
    if (gone.length) await db.query('DELETE FROM knowledge WHERE id IN (?)', [gone]);
    count.removed = gone.length;
    for (let i = 0; i < allIds.length; i += 500) await db.query('DELETE FROM kg_edges WHERE from_id IN (?)', [allIds.slice(i, i + 500)]);
    for (let i = 0; i < edges.length; i += 500) await db.query('INSERT IGNORE INTO kg_edges (from_id, to_id, rel, label) VALUES ?', [edges.slice(i, i + 500)]);
    await db.commit();
    return { ...count, links: edges.length };
  } catch (e) { await db.rollback(); throw e; } finally { db.release(); }
}

async function importTables(productId, connection, picked) {
  const { items, tables } = await withSource(connection, q => readItems(q, String(connection.database).trim(), picked));
  const counts = await save(productId, items, tables);
  return { ok: true, ...counts, tables: tables.map(({ name, rows, truncated }) => ({ name, rows, truncated })) };
}

module.exports = { listTables, importTables, isBlocked, isPersonal };
