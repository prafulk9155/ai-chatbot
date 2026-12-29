'use strict';
const mysql = require('mysql2/promise');
const cfg = require('./config');

const pool = mysql.createPool({
  ...cfg.db,
  waitForConnections: true,
  connectionLimit: 5,
  charset: 'utf8mb4',
  timezone: 'Z',
  supportBigNumbers: true,
});

// Schema is created/updated automatically on startup (idempotent).
const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS products (
     id INT AUTO_INCREMENT PRIMARY KEY,
     slug VARCHAR(64) NOT NULL UNIQUE,
     name VARCHAR(150) NOT NULL,
     description TEXT NULL,
     instructions TEXT NULL,
     welcome_message VARCHAR(500) NULL,
     public_key VARCHAR(64) NOT NULL UNIQUE,
     secret_key_hash CHAR(64) NOT NULL,
     allowed_origins TEXT NULL,
     model VARCHAR(120) NULL,
     active TINYINT(1) NOT NULL DEFAULT 1,
     created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
     updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
   ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,

  `CREATE TABLE IF NOT EXISTS knowledge (
     id INT AUTO_INCREMENT PRIMARY KEY,
     product_id INT NOT NULL,
     title VARCHAR(255) NOT NULL,
     content MEDIUMTEXT NOT NULL,
     tags VARCHAR(500) NULL,
     source VARCHAR(255) NULL,
     priority TINYINT NOT NULL DEFAULT 0,
     active TINYINT(1) NOT NULL DEFAULT 1,
     created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
     updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
     KEY idx_product (product_id, active),
     FULLTEXT KEY ft_knowledge (title, content, tags),
     CONSTRAINT fk_knowledge_product FOREIGN KEY (product_id) REFERENCES products(id) ON DELETE CASCADE
   ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,

  `CREATE TABLE IF NOT EXISTS chat_sessions (
     id CHAR(36) PRIMARY KEY,
     product_id INT NOT NULL,
     user_ref VARCHAR(120) NULL,
     ip_hash CHAR(16) NULL,
     created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
     last_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
     KEY idx_product_time (product_id, created_at),
     CONSTRAINT fk_session_product FOREIGN KEY (product_id) REFERENCES products(id) ON DELETE CASCADE
   ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,

  `CREATE TABLE IF NOT EXISTS chat_messages (
     id BIGINT AUTO_INCREMENT PRIMARY KEY,
     session_id CHAR(36) NOT NULL,
     product_id INT NOT NULL,
     role ENUM('user','assistant') NOT NULL,
     content TEXT NOT NULL,
     sources VARCHAR(255) NULL,
     no_context TINYINT(1) NOT NULL DEFAULT 0,
     provider VARCHAR(40) NULL,
     latency_ms INT NULL,
     created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
     KEY idx_session (session_id, id),
     KEY idx_product_time (product_id, created_at),
     CONSTRAINT fk_msg_session FOREIGN KEY (session_id) REFERENCES chat_sessions(id) ON DELETE CASCADE
   ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,

  // ---- knowledge graph (see graph.js) ----
  `CREATE TABLE IF NOT EXISTS kg_entities (
     id INT AUTO_INCREMENT PRIMARY KEY,
     product_id INT NOT NULL,
     name VARCHAR(120) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin NOT NULL,
     UNIQUE KEY uq_entity (product_id, name),
     CONSTRAINT fk_entity_product FOREIGN KEY (product_id) REFERENCES products(id) ON DELETE CASCADE
   ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,

  `CREATE TABLE IF NOT EXISTS kg_links (
     knowledge_id INT NOT NULL,
     entity_id INT NOT NULL,
     weight FLOAT NOT NULL DEFAULT 1,
     subject TINYINT NOT NULL DEFAULT 0,
     PRIMARY KEY (knowledge_id, entity_id),
     KEY idx_entity (entity_id, subject),
     CONSTRAINT fk_link_knowledge FOREIGN KEY (knowledge_id) REFERENCES knowledge(id) ON DELETE CASCADE,
     CONSTRAINT fk_link_entity FOREIGN KEY (entity_id) REFERENCES kg_entities(id) ON DELETE CASCADE
   ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,

  `CREATE TABLE IF NOT EXISTS kg_edges (
     from_id INT NOT NULL,
     to_id INT NOT NULL,
     rel VARCHAR(16) NOT NULL,
     label VARCHAR(120) NULL,
     PRIMARY KEY (from_id, to_id, rel),
     CONSTRAINT fk_edge_from FOREIGN KEY (from_id) REFERENCES knowledge(id) ON DELETE CASCADE,
     CONSTRAINT fk_edge_to FOREIGN KEY (to_id) REFERENCES knowledge(id) ON DELETE CASCADE
   ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,

  // ---- optional search by meaning (see embeddings.js) ----
  `CREATE TABLE IF NOT EXISTS knowledge_vectors (
     knowledge_id INT PRIMARY KEY,
     model VARCHAR(120) NOT NULL,
     source_at TIMESTAMP NULL DEFAULT NULL,
     text_hash CHAR(64) NOT NULL,
     vec BLOB NOT NULL,
     CONSTRAINT fk_vector_knowledge FOREIGN KEY (knowledge_id) REFERENCES knowledge(id) ON DELETE CASCADE
   ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,

  // ---- answers to repeated first questions, reused without an LLM call ----
  `CREATE TABLE IF NOT EXISTS answer_cache (
     product_id INT NOT NULL,
     question_hash CHAR(64) NOT NULL,
     version CHAR(64) NOT NULL,
     answer MEDIUMTEXT NOT NULL,
     sources TEXT NULL,
     hits INT NOT NULL DEFAULT 0,
     created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
     PRIMARY KEY (product_id, question_hash),
     KEY idx_created (created_at),
     CONSTRAINT fk_cache_product FOREIGN KEY (product_id) REFERENCES products(id) ON DELETE CASCADE
   ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
];

// Columns added after v1. MySQL 8 has no ADD COLUMN IF NOT EXISTS, so check first.
const COLUMNS = [
  ['products', 'kb_version', 'INT NOT NULL DEFAULT 0'],
  ['knowledge', 'source_ref', 'VARCHAR(190) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin NULL, ADD KEY idx_source_ref (product_id, source_ref)'],
  ['knowledge', 'indexed_at', 'TIMESTAMP NULL DEFAULT NULL, ADD KEY idx_state (product_id, active, updated_at, indexed_at)'],
  ['chat_messages', 'prompt_tokens', 'INT NULL'],
  ['chat_messages', 'completion_tokens', 'INT NULL'],
];

async function migrate() {
  for (const sql of SCHEMA) await pool.query(sql);
  for (const [table, column, ddl] of COLUMNS) {
    const [r] = await pool.query(
      'SELECT 1 FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND COLUMN_NAME = ?', [table, column]);
    if (!r.length) await pool.query(`ALTER TABLE ${table} ADD COLUMN ${column} ${ddl}`);
  }
}

async function waitForDb(tries = 30) {
  for (let i = 1; i <= tries; i++) {
    try { await pool.query('SELECT 1'); return; }
    catch (e) {
      if (i === tries) throw e;
      console.log(`DB not ready (${e.code || e.message}), retry ${i}/${tries}`);
      await new Promise(r => setTimeout(r, 2000));
    }
  }
}

module.exports = { pool, migrate, waitForDb, SCHEMA };
