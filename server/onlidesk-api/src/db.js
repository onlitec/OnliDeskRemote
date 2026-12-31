'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const bcrypt = require('bcryptjs');
const { DatabaseSync } = require('node:sqlite');

const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, '..', 'data');
fs.mkdirSync(DATA_DIR, { recursive: true });

const DB_PATH = path.join(DATA_DIR, 'onlidesk_api.sqlite3');
const db = new DatabaseSync(DB_PATH);

db.exec(`
  PRAGMA journal_mode = WAL;
  PRAGMA foreign_keys = ON;

  CREATE TABLE IF NOT EXISTS tenants (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    code TEXT NOT NULL UNIQUE,
    name TEXT NOT NULL,
    domain_alias TEXT NOT NULL UNIQUE,
    watch_enabled INTEGER NOT NULL DEFAULT 0,
    max_devices INTEGER NOT NULL DEFAULT 250,
    note TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  );

  CREATE TABLE IF NOT EXISTS users (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    tenant_id INTEGER NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    username TEXT NOT NULL UNIQUE,
    display_name TEXT NOT NULL DEFAULT '',
    email TEXT NOT NULL DEFAULT '',
    password_hash TEXT NOT NULL,
    role TEXT NOT NULL DEFAULT 'technician', -- superadmin | tenant_admin | technician
    status INTEGER NOT NULL DEFAULT 1,       -- 1=normal, 0=disabled
    note TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  );

  CREATE TABLE IF NOT EXISTS device_groups (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    tenant_id INTEGER NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    name TEXT NOT NULL,
    note TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    UNIQUE(tenant_id, name)
  );

  CREATE TABLE IF NOT EXISTS devices (
    id TEXT PRIMARY KEY,
    uuid TEXT NOT NULL DEFAULT '',
    tenant_id INTEGER NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    group_id INTEGER REFERENCES device_groups(id) ON DELETE SET NULL,
    alias TEXT UNIQUE,
    hostname TEXT NOT NULL DEFAULT '',
    username TEXT NOT NULL DEFAULT '',
    os TEXT NOT NULL DEFAULT '',
    cpu TEXT NOT NULL DEFAULT '',
    memory TEXT NOT NULL DEFAULT '',
    version TEXT NOT NULL DEFAULT '',
    note TEXT NOT NULL DEFAULT '',
    tags_json TEXT NOT NULL DEFAULT '[]',
    status INTEGER NOT NULL DEFAULT 1,
    last_seen_at TEXT NOT NULL DEFAULT (datetime('now')),
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  );

  CREATE TABLE IF NOT EXISTS address_books (
    guid TEXT PRIMARY KEY,
    tenant_id INTEGER NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    owner_user_id INTEGER REFERENCES users(id) ON DELETE CASCADE,
    name TEXT NOT NULL,
    is_personal INTEGER NOT NULL DEFAULT 0,
    color INTEGER NOT NULL DEFAULT 4280391411,
    note TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  );

  CREATE TABLE IF NOT EXISTS ab_peers (
    ab_guid TEXT NOT NULL REFERENCES address_books(guid) ON DELETE CASCADE,
    peer_id TEXT NOT NULL,
    username TEXT NOT NULL DEFAULT '',
    hostname TEXT NOT NULL DEFAULT '',
    alias TEXT NOT NULL DEFAULT '',
    platform TEXT NOT NULL DEFAULT '',
    tags_json TEXT NOT NULL DEFAULT '[]',
    note TEXT NOT NULL DEFAULT '',
    hash TEXT NOT NULL DEFAULT '',
    force_always_relay INTEGER NOT NULL DEFAULT 0,
    updated_at TEXT NOT NULL DEFAULT (datetime('now')),
    PRIMARY KEY (ab_guid, peer_id)
  );

  CREATE TABLE IF NOT EXISTS ab_tags (
    ab_guid TEXT NOT NULL REFERENCES address_books(guid) ON DELETE CASCADE,
    name TEXT NOT NULL,
    color INTEGER NOT NULL DEFAULT 4280391411,
    PRIMARY KEY (ab_guid, name)
  );

  CREATE TABLE IF NOT EXISTS audit_conns (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    tenant_id INTEGER REFERENCES tenants(id) ON DELETE SET NULL,
    peer_id TEXT NOT NULL DEFAULT '',
    conn_id INTEGER NOT NULL DEFAULT 0,
    action TEXT NOT NULL DEFAULT '',
    ip TEXT NOT NULL DEFAULT '',
    session_id INTEGER NOT NULL DEFAULT 0,
    conn_type INTEGER NOT NULL DEFAULT 0,
    uuid TEXT NOT NULL DEFAULT '',
    initiated_by TEXT NOT NULL DEFAULT '',
    raw_json TEXT NOT NULL DEFAULT '{}',
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  );

  CREATE TABLE IF NOT EXISTS audit_files (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    tenant_id INTEGER REFERENCES tenants(id) ON DELETE SET NULL,
    peer_id TEXT NOT NULL DEFAULT '',
    from_peer TEXT NOT NULL DEFAULT '',
    path TEXT NOT NULL DEFAULT '',
    is_file INTEGER NOT NULL DEFAULT 1,
    info TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  );

  CREATE TABLE IF NOT EXISTS revoked_tokens (
    token_hash TEXT PRIMARY KEY,
    revoked_at TEXT NOT NULL DEFAULT (datetime('now'))
  );

  CREATE INDEX IF NOT EXISTS idx_devices_tenant ON devices(tenant_id);
  CREATE INDEX IF NOT EXISTS idx_devices_last_seen ON devices(last_seen_at);
  CREATE INDEX IF NOT EXISTS idx_audit_conns_created ON audit_conns(created_at DESC);
  CREATE INDEX IF NOT EXISTS idx_audit_files_created ON audit_files(created_at DESC);
`);

function getOrCreateSecret() {
  if (process.env.JWT_SECRET && process.env.JWT_SECRET.length >= 24) {
    return process.env.JWT_SECRET;
  }
  const secretPath = path.join(DATA_DIR, 'jwt_secret.key');
  if (fs.existsSync(secretPath)) {
    return fs.readFileSync(secretPath, 'utf8').trim();
  }
  const secret = crypto.randomBytes(32).toString('hex');
  fs.writeFileSync(secretPath, secret, { mode: 0o600 });
  return secret;
}

function ensurePersonalAb(user) {
  const existing = db
    .prepare('SELECT guid FROM address_books WHERE owner_user_id = ? AND is_personal = 1')
    .get(user.id);
  if (existing) return existing.guid;
  const guid = crypto.randomUUID();
  db.prepare(
    'INSERT INTO address_books (guid, tenant_id, owner_user_id, name, is_personal, note) VALUES (?, ?, ?, ?, 1, ?)'
  ).run(guid, user.tenant_id, user.id, `Pessoal - ${user.username}`, 'Catálogo pessoal');
  return guid;
}

function ensureTenantSharedAb(tenant) {
  const existing = db
    .prepare('SELECT guid FROM address_books WHERE tenant_id = ? AND is_personal = 0')
    .get(tenant.id);
  if (existing) return existing.guid;
  const guid = crypto.randomUUID();
  db.prepare(
    'INSERT INTO address_books (guid, tenant_id, owner_user_id, name, is_personal, note) VALUES (?, ?, NULL, ?, 0, ?)'
  ).run(guid, tenant.id, `${tenant.name} (Compartilhado)`, `Catálogo corporativo do tenant ${tenant.code}`);
  return guid;
}

function seedDefaults() {
  let defaultTenant = db.prepare('SELECT * FROM tenants WHERE code = ?').get('onlitec');
  if (!defaultTenant) {
    db.prepare(
      'INSERT INTO tenants (code, name, domain_alias, watch_enabled, max_devices, note) VALUES (?, ?, ?, ?, ?, ?)'
    ).run('onlitec', 'Onlitec (Matriz)', 'onlitec', 1, 1000, 'Tenant principal da Onlitec');
    defaultTenant = db.prepare('SELECT * FROM tenants WHERE code = ?').get('onlitec');
  }
  ensureTenantSharedAb(defaultTenant);

  const defaultGroup = db
    .prepare('SELECT id FROM device_groups WHERE tenant_id = ? AND name = ?')
    .get(defaultTenant.id, 'Geral');
  if (!defaultGroup) {
    db.prepare('INSERT INTO device_groups (tenant_id, name, note) VALUES (?, ?, ?)').run(
      defaultTenant.id,
      'Geral',
      'Grupo padrão de dispositivos'
    );
  }

  const adminExists = db.prepare('SELECT id FROM users WHERE role = ? LIMIT 1').get('superadmin');
  if (!adminExists) {
    const adminUser = process.env.ONLIDESK_ADMIN_USER || 'admin';
    let adminPass = process.env.ONLIDESK_ADMIN_PASSWORD || '';
    if (!adminPass) {
      adminPass = crypto.randomBytes(12).toString('base64url');
      const credFile = path.join(DATA_DIR, 'initial_admin_credentials.txt');
      fs.writeFileSync(
        credFile,
        `username=${adminUser}\npassword=${adminPass}\n`,
        { mode: 0o600 }
      );
      console.log(`[BOOTSTRAP] Initial superadmin created (${adminUser}). Credentials saved to ${credFile}`);
    }
    const hash = bcrypt.hashSync(adminPass, 12);
    const info = db
      .prepare(
        'INSERT INTO users (tenant_id, username, display_name, email, password_hash, role, status, note) VALUES (?, ?, ?, ?, ?, ?, 1, ?)'
      )
      .run(
        defaultTenant.id,
        adminUser,
        'Administrador Onlitec',
        'contato@onlitec.com.br',
        hash,
        'superadmin',
        'Conta administrativa principal'
      );
    ensurePersonalAb({ id: info.lastInsertRowid, tenant_id: defaultTenant.id, username: adminUser });
  }
}

function syncHbbsPeers() {
  const hbbsDbPath = process.env.HBBS_DB_PATH || '/hbbs-data/db_v2.sqlite3';
  if (!fs.existsSync(hbbsDbPath)) return 0;
  let hbbsDb;
  try {
    hbbsDb = new DatabaseSync(hbbsDbPath, { readOnly: true });
    const rows = hbbsDb.prepare('SELECT id, info, created_at, note FROM peer').all();
    const defaultTenant = db.prepare('SELECT id FROM tenants WHERE code = ?').get('onlitec');
    if (!defaultTenant) return 0;
    const defaultGroup = db
      .prepare('SELECT id FROM device_groups WHERE tenant_id = ? ORDER BY id ASC LIMIT 1')
      .get(defaultTenant.id);

    const upsert = db.prepare(`
      INSERT INTO devices (id, tenant_id, group_id, hostname, username, os, note, last_seen_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        note = CASE WHEN devices.note = '' AND excluded.note != '' THEN excluded.note ELSE devices.note END
    `);

    let count = 0;
    for (const r of rows) {
      if (!r.id) continue;
      let parsed = {};
      try {
        if (r.info) parsed = JSON.parse(r.info);
      } catch (_) {}
      const ipNote = parsed.ip ? `IP hbbs: ${String(parsed.ip).replace(/^::ffff:/, '')}` : '';
      const lastSeen = r.created_at
        ? String(r.created_at).slice(0, 19)
        : new Date().toISOString().replace('T', ' ').slice(0, 19);
      upsert.run(
        String(r.id),
        defaultTenant.id,
        defaultGroup ? defaultGroup.id : null,
        parsed.device_name || parsed.hostname || '',
        parsed.username || '',
        parsed.os || '',
        r.note || ipNote,
        lastSeen
      );
      count++;
    }
    return count;
  } catch (err) {
    console.warn('[HBBS SYNC] Unable to read hbbs sqlite:', err.message);
    return 0;
  } finally {
    if (hbbsDb) {
      try { hbbsDb.close(); } catch (_) {}
    }
  }
}

seedDefaults();

module.exports = {
  db,
  DATA_DIR,
  getOrCreateSecret,
  ensurePersonalAb,
  ensureTenantSharedAb,
  syncHbbsPeers,
};
