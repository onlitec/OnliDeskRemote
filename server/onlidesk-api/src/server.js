'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const express = require('express');
const cors = require('cors');
const helmet = require('helmet');
const rateLimit = require('express-rate-limit');
const jwt = require('jsonwebtoken');
const bcrypt = require('bcryptjs');

const {
  db,
  getOrCreateSecret,
  ensurePersonalAb,
  ensureTenantSharedAb,
  syncHbbsPeers,
} = require('./db');

const app = express();
const PORT = Number(process.env.PORT || 3100);
const JWT_SECRET = getOrCreateSecret();
const JWT_EXPIRES = process.env.JWT_EXPIRES || '7d';

const SERVER_META = {
  id_server: process.env.ONLIDESK_ID_SERVER || 'id.remote.onlitec.com.br',
  relay_server: process.env.ONLIDESK_RELAY_SERVER || 'id.remote.onlitec.com.br',
  api_server: process.env.ONLIDESK_API_SERVER || 'https://remote.onlitec.com.br',
  ws_id: process.env.ONLIDESK_WS_ID || 'wss://remote.onlitec.com.br/ws/id',
  ws_relay: process.env.ONLIDESK_WS_RELAY || 'wss://remote.onlitec.com.br/ws/relay',
};

function readPublicKey() {
  if (process.env.ONLIDESK_PUB_KEY) return process.env.ONLIDESK_PUB_KEY.trim();
  const keyPath = process.env.HBBS_PUB_KEY_PATH || '/hbbs-data/id_ed25519.pub';
  try {
    if (fs.existsSync(keyPath)) return fs.readFileSync(keyPath, 'utf8').trim();
  } catch (_) {}
  return '';
}

app.set('trust proxy', 1);

app.use(
  helmet({
    contentSecurityPolicy: {
      directives: {
        defaultSrc: ["'self'"],
        scriptSrc: ["'self'"],
        styleSrc: ["'self'", "'unsafe-inline'"],
        imgSrc: ["'self'", 'data:'],
        connectSrc: ["'self'", 'https:', 'wss:'],
      },
    },
  })
);
app.use(cors({ origin: true, credentials: true }));

// Flutter client posts JSON on /api/login without Content-Type: application/json
app.use((req, res, next) => {
  express.json({ type: '*/*', limit: '2mb' })(req, res, (err) => {
    if (err) {
      req.body = {};
    }
    if (req.body === undefined || req.body === null) {
      req.body = {};
    }
    next();
  });
});

const loginLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 30,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Muitas tentativas de login. Aguarde alguns minutos.' },
});

function sha256Hex(str) {
  return crypto.createHash('sha256').update(str).digest('hex');
}

function signToken(user) {
  return jwt.sign(
    {
      sub: user.id,
      username: user.username,
      tenant_id: user.tenant_id,
      role: user.role,
    },
    JWT_SECRET,
    { expiresIn: JWT_EXPIRES }
  );
}

function extractToken(req) {
  const auth = req.headers.authorization || '';
  if (auth.startsWith('Bearer ')) return auth.slice(7).trim();
  return null;
}

function requireAuth(req, res, next) {
  const token = extractToken(req);
  if (!token) return res.status(401).json({ error: 'Authentication required' });
  const revoked = db.prepare('SELECT 1 FROM revoked_tokens WHERE token_hash = ?').get(sha256Hex(token));
  if (revoked) return res.status(401).json({ error: 'Token revoked' });

  try {
    const payload = jwt.verify(token, JWT_SECRET);
    const user = db
      .prepare(
        `SELECT u.*, t.code AS tenant_code, t.name AS tenant_name, t.domain_alias AS tenant_alias
         FROM users u JOIN tenants t ON t.id = u.tenant_id
         WHERE u.id = ?`
      )
      .get(payload.sub);
    if (!user || user.status !== 1) {
      return res.status(401).json({ error: 'User inactive or not found' });
    }
    req.user = user;
    req.token = token;
    return next();
  } catch (_) {
    return res.status(401).json({ error: 'Invalid or expired token' });
  }
}

function requireAdmin(req, res, next) {
  if (!req.user || (req.user.role !== 'superadmin' && req.user.role !== 'tenant_admin')) {
    return res.status(403).json({ error: 'Admin permission required' });
  }
  return next();
}

function requireSuperAdmin(req, res, next) {
  if (!req.user || req.user.role !== 'superadmin') {
    return res.status(403).json({ error: 'Superadmin permission required' });
  }
  return next();
}

function toUserPayload(user) {
  return {
    name: user.username,
    display_name: user.display_name || user.username,
    avatar: '',
    email: user.email || '',
    note: user.note || '',
    status: user.status,
    info: {
      email_verification: false,
      email_alarm_notification: false,
      other: {
        tenant_code: user.tenant_code || '',
        tenant_name: user.tenant_name || '',
        role: user.role,
      },
    },
    is_admin: user.role === 'superadmin' || user.role === 'tenant_admin',
  };
}

function isOnline(lastSeenAt) {
  if (!lastSeenAt) return false;
  const ts = Date.parse(lastSeenAt.replace(' ', 'T') + 'Z');
  if (Number.isNaN(ts)) return false;
  return Date.now() - ts < 5 * 60 * 1000;
}

function canAccessAb(user, ab) {
  if (!ab) return false;
  if (ab.is_personal === 1) return ab.owner_user_id === user.id;
  if (user.role === 'superadmin') return true;
  return ab.tenant_id === user.tenant_id;
}

// ═══════════════════════════════════════════════════════════════
// HEALTH
// ═══════════════════════════════════════════════════════════════
app.get('/health', (_req, res) => {
  res.json({ status: 'ok', service: 'onlidesk-remote-api', ts: new Date().toISOString() });
});

// ═══════════════════════════════════════════════════════════════
// CLIENT PROTOCOL (RustDesk / OnliDesk Desktop, Mobile & Web)
// ═══════════════════════════════════════════════════════════════

app.get('/api/login-options', (_req, res) => {
  res.json([]);
});

app.post('/api/login', loginLimiter, (req, res) => {
  const { username, password } = req.body || {};
  if (!username || !password) {
    return res.status(400).json({ error: 'Usuário e senha são obrigatórios' });
  }
  const user = db
    .prepare(
      `SELECT u.*, t.code AS tenant_code, t.name AS tenant_name, t.domain_alias AS tenant_alias
       FROM users u JOIN tenants t ON t.id = u.tenant_id
       WHERE lower(u.username) = lower(?)`
    )
    .get(String(username).trim());

  if (!user || !bcrypt.compareSync(String(password), user.password_hash)) {
    return res.status(401).json({ error: 'Usuário ou senha inválidos' });
  }
  if (user.status !== 1) {
    return res.status(403).json({ error: 'Usuário desativado' });
  }

  ensurePersonalAb(user);
  const accessToken = signToken(user);
  res.json({
    access_token: accessToken,
    type: 'access_token',
    tfa_type: '',
    secret: '',
    user: toUserPayload(user),
  });
});

app.post('/api/logout', requireAuth, (req, res) => {
  db.prepare('INSERT OR IGNORE INTO revoked_tokens (token_hash) VALUES (?)').run(sha256Hex(req.token));
  res.json({});
});

app.post('/api/currentUser', requireAuth, (req, res) => {
  res.json(toUserPayload(req.user));
});

app.post('/api/sysinfo_ver', (_req, res) => {
  res.type('text/plain').send('1');
});

app.post('/api/sysinfo', (req, res) => {
  const body = req.body || {};
  const id = String(body.id || '').trim();
  if (!id) return res.status(400).type('text/plain').send('ID_NOT_FOUND');

  // Resolve tenant via preset_device_group_name or preset_address_book_name or default 'onlitec'
  const presetGroup = String(body.preset_device_group_name || '').trim();
  const presetTenant = String(body.preset_address_book_name || body.tenant_code || '').trim();

  let tenant = presetTenant
    ? db.prepare('SELECT * FROM tenants WHERE lower(code) = lower(?) OR lower(name) = lower(?)').get(presetTenant, presetTenant)
    : null;
  if (!tenant) {
    tenant = db.prepare('SELECT * FROM tenants WHERE code = ?').get('onlitec');
  }

  let groupId = null;
  if (presetGroup) {
    let grp = db
      .prepare('SELECT id FROM device_groups WHERE tenant_id = ? AND lower(name) = lower(?)')
      .get(tenant.id, presetGroup);
    if (!grp) {
      const info = db
        .prepare('INSERT INTO device_groups (tenant_id, name, note) VALUES (?, ?, ?)')
        .run(tenant.id, presetGroup, 'Criado automaticamente via sysinfo');
      groupId = info.lastInsertRowid;
    } else {
      groupId = grp.id;
    }
  } else {
    const grp = db.prepare('SELECT id FROM device_groups WHERE tenant_id = ? ORDER BY id ASC LIMIT 1').get(tenant.id);
    if (grp) groupId = grp.id;
  }

  const now = new Date().toISOString().replace('T', ' ').slice(0, 19);
  const hostname = String(body.hostname || body.device_name || '');
  const username = String(body.username || '');
  const osStr = String(body.os || '');
  const cpu = String(body.cpu || '');
  const memory = String(body.memory || '');
  const version = String(body.version || '');
  const uuid = String(body.uuid || '');
  const note = String(body.note || body.preset_note || '');
  const aliasInput = String(body.preset_address_book_alias || '').trim();

  const existing = db.prepare('SELECT id, alias FROM devices WHERE id = ?').get(id);
  if (existing) {
    db.prepare(
      `UPDATE devices SET
        uuid = CASE WHEN ? != '' THEN ? ELSE uuid END,
        hostname = CASE WHEN ? != '' THEN ? ELSE hostname END,
        username = CASE WHEN ? != '' THEN ? ELSE username END,
        os = CASE WHEN ? != '' THEN ? ELSE os END,
        cpu = CASE WHEN ? != '' THEN ? ELSE cpu END,
        memory = CASE WHEN ? != '' THEN ? ELSE memory END,
        version = CASE WHEN ? != '' THEN ? ELSE version END,
        note = CASE WHEN ? != '' THEN ? ELSE note END,
        last_seen_at = ?
       WHERE id = ?`
    ).run(
      uuid, uuid,
      hostname, hostname,
      username, username,
      osStr, osStr,
      cpu, cpu,
      memory, memory,
      version, version,
      note, note,
      now,
      id
    );
  } else {
    let safeAlias = null;
    if (aliasInput) {
      const taken = db.prepare('SELECT 1 FROM devices WHERE lower(alias) = lower(?)').get(aliasInput);
      if (!taken) safeAlias = aliasInput;
    }
    db.prepare(
      `INSERT INTO devices (id, uuid, tenant_id, group_id, alias, hostname, username, os, cpu, memory, version, note, last_seen_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(id, uuid, tenant.id, groupId, safeAlias, hostname, username, osStr, cpu, memory, version, note, now);
  }

  res.type('text/plain').send('SYSINFO_UPDATED');
});

app.post('/api/heartbeat', (req, res) => {
  const body = req.body || {};
  const id = String(body.id || '').trim();
  const uuid = String(body.uuid || '').trim();
  if (!id) return res.json({});

  const now = new Date().toISOString().replace('T', ' ').slice(0, 19);
  const existing = db.prepare('SELECT id, hostname FROM devices WHERE id = ?').get(id);
  if (existing) {
    db.prepare('UPDATE devices SET last_seen_at = ?, uuid = CASE WHEN ? != "" THEN ? ELSE uuid END WHERE id = ?')
      .run(now, uuid, uuid, id);
    if (!existing.hostname) {
      return res.json({ sysinfo: true });
    }
    return res.json({});
  }
  const defaultTenant = db.prepare('SELECT id FROM tenants WHERE code = ?').get('onlitec');
  if (defaultTenant) {
    db.prepare('INSERT OR IGNORE INTO devices (id, uuid, tenant_id, last_seen_at) VALUES (?, ?, ?, ?)')
      .run(id, uuid, defaultTenant.id, now);
  }
  return res.json({ sysinfo: true });
});

// Address Book — Modern endpoints
app.post('/api/ab/personal', requireAuth, (req, res) => {
  const guid = ensurePersonalAb(req.user);
  res.json({ guid });
});

app.post('/api/ab/shared/profiles', requireAuth, (req, res) => {
  let rows;
  if (req.user.role === 'superadmin') {
    rows = db.prepare('SELECT * FROM address_books WHERE is_personal = 0 ORDER BY name ASC').all();
  } else {
    rows = db
      .prepare('SELECT * FROM address_books WHERE is_personal = 0 AND tenant_id = ? ORDER BY name ASC')
      .all(req.user.tenant_id);
  }
  const data = rows.map((ab) => ({
    guid: ab.guid,
    name: ab.name,
    note: ab.note || '',
    info: { color: ab.color || 4280391411 },
    rule: req.user.role === 'technician' ? 2 : 3,
  }));
  res.json({ total: data.length, data });
});

app.post('/api/ab/peers', requireAuth, (req, res) => {
  const abGuid = String(req.query.ab || req.body.ab || '').trim();
  const ab = db.prepare('SELECT * FROM address_books WHERE guid = ?').get(abGuid);
  if (!canAccessAb(req.user, ab)) {
    return res.status(403).json({ error: 'Sem permissão para este catálogo' });
  }
  const current = Math.max(1, Number(req.query.current || 1));
  const pageSize = Math.min(500, Math.max(1, Number(req.query.pageSize || 100)));
  const offset = (current - 1) * pageSize;

  const totalRow = db.prepare('SELECT COUNT(*) AS c FROM ab_peers WHERE ab_guid = ?').get(abGuid);
  const rows = db
    .prepare('SELECT * FROM ab_peers WHERE ab_guid = ? ORDER BY alias ASC, hostname ASC, peer_id ASC LIMIT ? OFFSET ?')
    .all(abGuid, pageSize, offset);

  const data = rows.map((p) => {
    let tags = [];
    try { tags = JSON.parse(p.tags_json || '[]'); } catch (_) {}
    return {
      id: p.peer_id,
      username: p.username || '',
      hostname: p.hostname || '',
      alias: p.alias || '',
      platform: p.platform || '',
      tags,
      hash: p.hash || '',
      note: p.note || '',
      forceAlwaysRelay: p.force_always_relay === 1,
    };
  });
  res.json({ total: totalRow.c, data });
});

app.post('/api/ab/peer/add/:guid', requireAuth, (req, res) => {
  const ab = db.prepare('SELECT * FROM address_books WHERE guid = ?').get(req.params.guid);
  if (!canAccessAb(req.user, ab)) return res.status(403).json({ error: 'Forbidden' });
  const p = req.body || {};
  const peerId = String(p.id || '').trim();
  if (!peerId) return res.status(400).json({ error: 'Peer id required' });

  db.prepare(
    `INSERT INTO ab_peers (ab_guid, peer_id, username, hostname, alias, platform, tags_json, note, hash, force_always_relay, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, datetime('now'))
     ON CONFLICT(ab_guid, peer_id) DO UPDATE SET
       username=excluded.username, hostname=excluded.hostname, alias=excluded.alias,
       platform=excluded.platform, tags_json=excluded.tags_json, note=excluded.note,
       hash=excluded.hash, force_always_relay=excluded.force_always_relay, updated_at=datetime('now')`
  ).run(
    ab.guid,
    peerId,
    String(p.username || ''),
    String(p.hostname || ''),
    String(p.alias || ''),
    String(p.platform || ''),
    JSON.stringify(Array.isArray(p.tags) ? p.tags : []),
    String(p.note || ''),
    String(p.hash || ''),
    p.forceAlwaysRelay ? 1 : 0
  );
  res.json({});
});

app.put('/api/ab/peer/update/:guid', requireAuth, (req, res) => {
  const ab = db.prepare('SELECT * FROM address_books WHERE guid = ?').get(req.params.guid);
  if (!canAccessAb(req.user, ab)) return res.status(403).json({ error: 'Forbidden' });
  const p = req.body || {};
  const peerId = String(p.id || '').trim();
  if (!peerId) return res.status(400).json({ error: 'Peer id required' });

  db.prepare(
    `UPDATE ab_peers SET
       username = COALESCE(?, username),
       hostname = COALESCE(?, hostname),
       alias = COALESCE(?, alias),
       platform = COALESCE(?, platform),
       tags_json = COALESCE(?, tags_json),
       note = COALESCE(?, note),
       hash = COALESCE(?, hash),
       updated_at = datetime('now')
     WHERE ab_guid = ? AND peer_id = ?`
  ).run(
    p.username !== undefined ? String(p.username) : null,
    p.hostname !== undefined ? String(p.hostname) : null,
    p.alias !== undefined ? String(p.alias) : null,
    p.platform !== undefined ? String(p.platform) : null,
    Array.isArray(p.tags) ? JSON.stringify(p.tags) : null,
    p.note !== undefined ? String(p.note) : null,
    p.hash !== undefined ? String(p.hash) : null,
    ab.guid,
    peerId
  );
  res.json({});
});

app.delete('/api/ab/peer/:guid', requireAuth, (req, res) => {
  const ab = db.prepare('SELECT * FROM address_books WHERE guid = ?').get(req.params.guid);
  if (!canAccessAb(req.user, ab)) return res.status(403).json({ error: 'Forbidden' });
  const ids = Array.isArray(req.body) ? req.body : req.body.ids || [];
  const del = db.prepare('DELETE FROM ab_peers WHERE ab_guid = ? AND peer_id = ?');
  for (const id of ids) {
    del.run(ab.guid, String(id));
  }
  res.json({});
});

app.post('/api/ab/tags/:guid', requireAuth, (req, res) => {
  const ab = db.prepare('SELECT * FROM address_books WHERE guid = ?').get(req.params.guid);
  if (!canAccessAb(req.user, ab)) return res.status(403).json({ error: 'Forbidden' });
  const tags = db.prepare('SELECT name, color FROM ab_tags WHERE ab_guid = ? ORDER BY name ASC').all(ab.guid);
  res.json(tags);
});

app.post('/api/ab/tag/add/:guid', requireAuth, (req, res) => {
  const ab = db.prepare('SELECT * FROM address_books WHERE guid = ?').get(req.params.guid);
  if (!canAccessAb(req.user, ab)) return res.status(403).json({ error: 'Forbidden' });
  const { name, color } = req.body || {};
  if (!name) return res.status(400).json({ error: 'Tag name required' });
  db.prepare('INSERT OR REPLACE INTO ab_tags (ab_guid, name, color) VALUES (?, ?, ?)').run(
    ab.guid,
    String(name),
    Number(color || 4280391411)
  );
  res.json({});
});

app.put('/api/ab/tag/update/:guid', requireAuth, (req, res) => {
  const ab = db.prepare('SELECT * FROM address_books WHERE guid = ?').get(req.params.guid);
  if (!canAccessAb(req.user, ab)) return res.status(403).json({ error: 'Forbidden' });
  const { name, color } = req.body || {};
  if (name) {
    db.prepare('UPDATE ab_tags SET color = ? WHERE ab_guid = ? AND name = ?').run(
      Number(color || 4280391411),
      ab.guid,
      String(name)
    );
  }
  res.json({});
});

app.put('/api/ab/tag/rename/:guid', requireAuth, (req, res) => {
  const ab = db.prepare('SELECT * FROM address_books WHERE guid = ?').get(req.params.guid);
  if (!canAccessAb(req.user, ab)) return res.status(403).json({ error: 'Forbidden' });
  const { old, new: newName } = req.body || {};
  if (old && newName) {
    db.prepare('UPDATE ab_tags SET name = ? WHERE ab_guid = ? AND name = ?').run(String(newName), ab.guid, String(old));
  }
  res.json({});
});

app.delete('/api/ab/tag/:guid', requireAuth, (req, res) => {
  const ab = db.prepare('SELECT * FROM address_books WHERE guid = ?').get(req.params.guid);
  if (!canAccessAb(req.user, ab)) return res.status(403).json({ error: 'Forbidden' });
  const names = Array.isArray(req.body) ? req.body : [];
  const del = db.prepare('DELETE FROM ab_tags WHERE ab_guid = ? AND name = ?');
  for (const name of names) del.run(ab.guid, String(name));
  res.json({});
});

app.post('/api/ab/settings', requireAuth, (_req, res) => {
  res.json({ max_peer_one_ab: 5000 });
});

// Devices list for client Group / Address Book
app.get('/api/peers', requireAuth, (req, res) => {
  const current = Math.max(1, Number(req.query.current || 1));
  const pageSize = Math.min(500, Math.max(1, Number(req.query.pageSize || 100)));
  const offset = (current - 1) * pageSize;

  let totalRow;
  let rows;
  if (req.user.role === 'superadmin') {
    totalRow = db.prepare('SELECT COUNT(*) AS c FROM devices WHERE status = 1').get();
    rows = db
      .prepare(
        `SELECT d.*, g.name AS group_name, t.name AS tenant_name
         FROM devices d
         LEFT JOIN device_groups g ON g.id = d.group_id
         JOIN tenants t ON t.id = d.tenant_id
         WHERE d.status = 1
         ORDER BY d.last_seen_at DESC LIMIT ? OFFSET ?`
      )
      .all(pageSize, offset);
  } else {
    totalRow = db.prepare('SELECT COUNT(*) AS c FROM devices WHERE status = 1 AND tenant_id = ?').get(req.user.tenant_id);
    rows = db
      .prepare(
        `SELECT d.*, g.name AS group_name, t.name AS tenant_name
         FROM devices d
         LEFT JOIN device_groups g ON g.id = d.group_id
         JOIN tenants t ON t.id = d.tenant_id
         WHERE d.status = 1 AND d.tenant_id = ?
         ORDER BY d.last_seen_at DESC LIMIT ? OFFSET ?`
      )
      .all(req.user.tenant_id, pageSize, offset);
  }

  const data = rows.map((d) => ({
    id: d.id,
    info: {
      username: d.username || '',
      os: d.os || '',
      device_name: d.alias || d.hostname || d.id,
    },
    status: d.status,
    user: d.username || '',
    user_name: d.username || '',
    device_group_name: d.group_name || d.tenant_name || '',
    note: d.note || '',
  }));
  res.json({ total: totalRow.c, data });
});

app.get('/api/device-group/accessible', requireAuth, (req, res) => {
  const rows =
    req.user.role === 'superadmin'
      ? db.prepare('SELECT g.id, g.name, t.name AS tenant_name FROM device_groups g JOIN tenants t ON t.id = g.tenant_id').all()
      : db.prepare('SELECT id, name FROM device_groups WHERE tenant_id = ?').all(req.user.tenant_id);
  res.json({ total: rows.length, data: rows.map((r) => ({ name: r.name })) });
});

app.get('/api/users', requireAuth, (req, res) => {
  const rows =
    req.user.role === 'superadmin'
      ? db.prepare('SELECT username, display_name, email, status, role FROM users').all()
      : db.prepare('SELECT username, display_name, email, status, role FROM users WHERE tenant_id = ?').all(req.user.tenant_id);
  res.json({
    total: rows.length,
    data: rows.map((u) => ({
      name: u.username,
      display_name: u.display_name || u.username,
      email: u.email || '',
      status: u.status,
      is_admin: u.role === 'superadmin' || u.role === 'tenant_admin',
    })),
  });
});

// Alias resolver (AnyDesk-style alias@tenant -> peer ID)
app.get('/api/resolve/:alias', requireAuth, (req, res) => {
  const alias = String(req.params.alias || '').trim();
  const dev =
    req.user.role === 'superadmin'
      ? db.prepare('SELECT id, alias, hostname, os, tenant_id FROM devices WHERE lower(alias) = lower(?)').get(alias)
      : db
          .prepare('SELECT id, alias, hostname, os, tenant_id FROM devices WHERE lower(alias) = lower(?) AND tenant_id = ?')
          .get(alias, req.user.tenant_id);
  if (!dev) return res.status(404).json({ error: 'Alias não encontrado' });
  res.json(dev);
});

// Audit endpoints (called by OnliDesk host/client)
function recordConnAudit(req, res) {
  const b = req.body || {};
  const peerId = String(b.id || b.peer_id || '');
  const dev = peerId ? db.prepare('SELECT tenant_id FROM devices WHERE id = ?').get(peerId) : null;
  db.prepare(
    `INSERT INTO audit_conns (tenant_id, peer_id, conn_id, action, ip, session_id, conn_type, uuid, initiated_by, raw_json)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(
    dev ? dev.tenant_id : null,
    peerId,
    Number(b.conn_id || 0),
    String(b.action || 'conn'),
    String(b.ip || req.ip || ''),
    Number(b.session_id || 0),
    Number(b.type || 0),
    String(b.uuid || ''),
    String(b.peer?.id || b.from_peer || ''),
    JSON.stringify(b)
  );
  res.json({});
}

app.post('/api/audit/conn', recordConnAudit);
app.post('/api/audit', recordConnAudit);

app.post('/api/audit/file', (req, res) => {
  const b = req.body || {};
  const peerId = String(b.id || b.peer_id || '');
  const dev = peerId ? db.prepare('SELECT tenant_id FROM devices WHERE id = ?').get(peerId) : null;
  db.prepare(
    `INSERT INTO audit_files (tenant_id, peer_id, from_peer, path, is_file, info)
     VALUES (?, ?, ?, ?, ?, ?)`
  ).run(
    dev ? dev.tenant_id : null,
    peerId,
    String(b.peer_id || b.from_peer || ''),
    String(b.path || ''),
    b.is_file === false ? 0 : 1,
    typeof b.info === 'string' ? b.info : JSON.stringify(b.info || {})
  );
  res.json({});
});

// ═══════════════════════════════════════════════════════════════
// WEB ADMIN CONSOLE API (/api/admin/*)
// ═══════════════════════════════════════════════════════════════

app.get('/api/admin/overview', requireAuth, (req, res) => {
  syncHbbsPeers();
  const isSuper = req.user.role === 'superadmin';
  const tenantFilter = isSuper ? '' : 'WHERE tenant_id = ?';
  const args = isSuper ? [] : [req.user.tenant_id];

  const tenantsCount = isSuper ? db.prepare('SELECT COUNT(*) AS c FROM tenants').get().c : 1;
  const usersCount = db.prepare(`SELECT COUNT(*) AS c FROM users ${tenantFilter}`).get(...args).c;
  const devices = db.prepare(`SELECT id, last_seen_at FROM devices ${tenantFilter}`).all(...args);
  const onlineCount = devices.filter((d) => isOnline(d.last_seen_at)).length;
  const auditsCount = isSuper
    ? db.prepare('SELECT COUNT(*) AS c FROM audit_conns').get().c
    : db.prepare('SELECT COUNT(*) AS c FROM audit_conns WHERE tenant_id = ?').get(req.user.tenant_id).c;

  res.json({
    user: {
      id: req.user.id,
      username: req.user.username,
      display_name: req.user.display_name,
      role: req.user.role,
      tenant_id: req.user.tenant_id,
      tenant_code: req.user.tenant_code,
      tenant_name: req.user.tenant_name,
    },
    stats: {
      tenants: tenantsCount,
      users: usersCount,
      devices_total: devices.length,
      devices_online: onlineCount,
      audit_events: auditsCount,
    },
    server: {
      ...SERVER_META,
      public_key: readPublicKey(),
    },
  });
});

// Tenants CRUD
app.get('/api/admin/tenants', requireAuth, (req, res) => {
  const rows =
    req.user.role === 'superadmin'
      ? db
          .prepare(
            `SELECT t.*,
              (SELECT COUNT(*) FROM devices d WHERE d.tenant_id = t.id) AS device_count,
              (SELECT COUNT(*) FROM users u WHERE u.tenant_id = t.id) AS user_count
             FROM tenants t ORDER BY t.id ASC`
          )
          .all()
      : db
          .prepare(
            `SELECT t.*,
              (SELECT COUNT(*) FROM devices d WHERE d.tenant_id = t.id) AS device_count,
              (SELECT COUNT(*) FROM users u WHERE u.tenant_id = t.id) AS user_count
             FROM tenants t WHERE t.id = ?`
          )
          .all(req.user.tenant_id);
  res.json({ data: rows });
});

app.post('/api/admin/tenants', requireAuth, requireSuperAdmin, (req, res) => {
  const { code, name, domain_alias, watch_enabled, max_devices, note } = req.body || {};
  const cleanCode = String(code || '').trim().toLowerCase().replace(/[^a-z0-9-_]/g, '');
  const cleanAlias = String(domain_alias || cleanCode).trim().toLowerCase().replace(/[^a-z0-9-]/g, '');
  if (!cleanCode || !name) return res.status(400).json({ error: 'Código e nome da empresa são obrigatórios' });

  try {
    const info = db
      .prepare(
        'INSERT INTO tenants (code, name, domain_alias, watch_enabled, max_devices, note) VALUES (?, ?, ?, ?, ?, ?)'
      )
      .run(
        cleanCode,
        String(name).trim(),
        cleanAlias,
        watch_enabled ? 1 : 0,
        Number(max_devices || 250),
        String(note || '')
      );
    const tenant = db.prepare('SELECT * FROM tenants WHERE id = ?').get(info.lastInsertRowid);
    ensureTenantSharedAb(tenant);
    db.prepare('INSERT INTO device_groups (tenant_id, name, note) VALUES (?, ?, ?)').run(
      tenant.id,
      'Geral',
      'Grupo padrão'
    );
    res.status(201).json({ data: tenant });
  } catch (err) {
    res.status(409).json({ error: 'Código ou domínio de alias já existe' });
  }
});

app.delete('/api/admin/tenants/:id', requireAuth, requireSuperAdmin, (req, res) => {
  const id = Number(req.params.id);
  const t = db.prepare('SELECT code FROM tenants WHERE id = ?').get(id);
  if (!t) return res.status(404).json({ error: 'Tenant não encontrado' });
  if (t.code === 'onlitec') return res.status(400).json({ error: 'Não é permitido remover o tenant principal' });
  db.prepare('DELETE FROM tenants WHERE id = ?').run(id);
  res.json({ ok: true });
});

// Users CRUD
app.get('/api/admin/users', requireAuth, requireAdmin, (req, res) => {
  const rows =
    req.user.role === 'superadmin'
      ? db
          .prepare(
            `SELECT u.id, u.tenant_id, u.username, u.display_name, u.email, u.role, u.status, u.note, u.created_at,
                    t.code AS tenant_code, t.name AS tenant_name
             FROM users u JOIN tenants t ON t.id = u.tenant_id ORDER BY u.id ASC`
          )
          .all()
      : db
          .prepare(
            `SELECT u.id, u.tenant_id, u.username, u.display_name, u.email, u.role, u.status, u.note, u.created_at,
                    t.code AS tenant_code, t.name AS tenant_name
             FROM users u JOIN tenants t ON t.id = u.tenant_id WHERE u.tenant_id = ? ORDER BY u.id ASC`
          )
          .all(req.user.tenant_id);
  res.json({ data: rows });
});

app.post('/api/admin/users', requireAuth, requireAdmin, (req, res) => {
  const { tenant_id, username, display_name, email, password, role, note } = req.body || {};
  const cleanUser = String(username || '').trim();
  if (!cleanUser || !password || String(password).length < 8) {
    return res.status(400).json({ error: 'Usuário e senha (mínimo 8 caracteres) são obrigatórios' });
  }
  const targetTenant = req.user.role === 'superadmin' ? Number(tenant_id || req.user.tenant_id) : req.user.tenant_id;
  const allowedRoles = req.user.role === 'superadmin' ? ['superadmin', 'tenant_admin', 'technician'] : ['tenant_admin', 'technician'];
  const finalRole = allowedRoles.includes(role) ? role : 'technician';

  try {
    const hash = bcrypt.hashSync(String(password), 12);
    const info = db
      .prepare(
        'INSERT INTO users (tenant_id, username, display_name, email, password_hash, role, status, note) VALUES (?, ?, ?, ?, ?, ?, 1, ?)'
      )
      .run(targetTenant, cleanUser, String(display_name || cleanUser), String(email || ''), hash, finalRole, String(note || ''));
    ensurePersonalAb({ id: info.lastInsertRowid, tenant_id: targetTenant, username: cleanUser });
    res.status(201).json({ id: info.lastInsertRowid });
  } catch (_) {
    res.status(409).json({ error: 'Nome de usuário já existe' });
  }
});

app.patch('/api/admin/users/:id/password', requireAuth, (req, res) => {
  const targetId = Number(req.params.id);
  const { password } = req.body || {};
  if (!password || String(password).length < 8) {
    return res.status(400).json({ error: 'A nova senha deve ter no mínimo 8 caracteres' });
  }
  const target = db.prepare('SELECT id, tenant_id FROM users WHERE id = ?').get(targetId);
  if (!target) return res.status(404).json({ error: 'Usuário não encontrado' });
  const canEdit =
    req.user.id === target.id ||
    req.user.role === 'superadmin' ||
    (req.user.role === 'tenant_admin' && target.tenant_id === req.user.tenant_id);
  if (!canEdit) return res.status(403).json({ error: 'Sem permissão' });

  db.prepare('UPDATE users SET password_hash = ? WHERE id = ?').run(bcrypt.hashSync(String(password), 12), targetId);
  res.json({ ok: true });
});

app.delete('/api/admin/users/:id', requireAuth, requireAdmin, (req, res) => {
  const targetId = Number(req.params.id);
  if (targetId === req.user.id) return res.status(400).json({ error: 'Não é possível excluir seu próprio usuário' });
  const target = db.prepare('SELECT id, tenant_id FROM users WHERE id = ?').get(targetId);
  if (!target) return res.status(404).json({ error: 'Usuário não encontrado' });
  if (req.user.role !== 'superadmin' && target.tenant_id !== req.user.tenant_id) {
    return res.status(403).json({ error: 'Sem permissão' });
  }
  db.prepare('DELETE FROM users WHERE id = ?').run(targetId);
  res.json({ ok: true });
});

// Devices & Aliases CRUD
app.get('/api/admin/devices', requireAuth, (req, res) => {
  syncHbbsPeers();
  const rows =
    req.user.role === 'superadmin'
      ? db
          .prepare(
            `SELECT d.*, t.code AS tenant_code, t.name AS tenant_name, t.domain_alias AS tenant_alias, g.name AS group_name
             FROM devices d
             JOIN tenants t ON t.id = d.tenant_id
             LEFT JOIN device_groups g ON g.id = d.group_id
             ORDER BY d.last_seen_at DESC`
          )
          .all()
      : db
          .prepare(
            `SELECT d.*, t.code AS tenant_code, t.name AS tenant_name, t.domain_alias AS tenant_alias, g.name AS group_name
             FROM devices d
             JOIN tenants t ON t.id = d.tenant_id
             LEFT JOIN device_groups g ON g.id = d.group_id
             WHERE d.tenant_id = ?
             ORDER BY d.last_seen_at DESC`
          )
          .all(req.user.tenant_id);
  res.json({ data: rows.map((d) => ({ ...d, online: isOnline(d.last_seen_at) })) });
});

app.put('/api/admin/devices/:id', requireAuth, requireAdmin, (req, res) => {
  const id = String(req.params.id).trim();
  const existing = db.prepare('SELECT * FROM devices WHERE id = ?').get(id);
  if (!existing) return res.status(404).json({ error: 'Dispositivo não encontrado' });
  if (req.user.role !== 'superadmin' && existing.tenant_id !== req.user.tenant_id) {
    return res.status(403).json({ error: 'Sem permissão' });
  }

  const { alias, tenant_id, note, hostname } = req.body || {};
  const nextTenantId = req.user.role === 'superadmin' && tenant_id ? Number(tenant_id) : existing.tenant_id;
  const cleanAlias = alias !== undefined ? String(alias).trim() || null : existing.alias;

  try {
    db.prepare(
      'UPDATE devices SET alias = ?, tenant_id = ?, note = ?, hostname = ? WHERE id = ?'
    ).run(
      cleanAlias,
      nextTenantId,
      note !== undefined ? String(note) : existing.note,
      hostname !== undefined ? String(hostname) : existing.hostname,
      id
    );

    // Sync into tenant's shared Address Book automatically
    const tenant = db.prepare('SELECT * FROM tenants WHERE id = ?').get(nextTenantId);
    if (tenant) {
      const abGuid = ensureTenantSharedAb(tenant);
      const updated = db.prepare('SELECT * FROM devices WHERE id = ?').get(id);
      db.prepare(
        `INSERT INTO ab_peers (ab_guid, peer_id, username, hostname, alias, platform, note, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, datetime('now'))
         ON CONFLICT(ab_guid, peer_id) DO UPDATE SET
           hostname = excluded.hostname, alias = excluded.alias, note = excluded.note, updated_at = datetime('now')`
      ).run(abGuid, updated.id, updated.username, updated.hostname, updated.alias || '', updated.os, updated.note);
    }

    res.json({ ok: true });
  } catch (_) {
    res.status(409).json({ error: 'Alias já está em uso por outro dispositivo' });
  }
});

// Audits
app.get('/api/admin/audits', requireAuth, (req, res) => {
  const conns =
    req.user.role === 'superadmin'
      ? db.prepare('SELECT * FROM audit_conns ORDER BY id DESC LIMIT 200').all()
      : db.prepare('SELECT * FROM audit_conns WHERE tenant_id = ? ORDER BY id DESC LIMIT 200').all(req.user.tenant_id);
  const files =
    req.user.role === 'superadmin'
      ? db.prepare('SELECT * FROM audit_files ORDER BY id DESC LIMIT 200').all()
      : db.prepare('SELECT * FROM audit_files WHERE tenant_id = ? ORDER BY id DESC LIMIT 200').all(req.user.tenant_id);
  res.json({ connections: conns, files });
});

// White-label installer config generator per tenant
app.get('/api/admin/installer/:tenantCode', requireAuth, (req, res) => {
  const code = String(req.params.tenantCode || '').trim().toLowerCase();
  const tenant = db.prepare('SELECT * FROM tenants WHERE lower(code) = ?').get(code);
  if (!tenant) return res.status(404).json({ error: 'Tenant não encontrado' });
  if (req.user.role !== 'superadmin' && tenant.id !== req.user.tenant_id) {
    return res.status(403).json({ error: 'Sem permissão' });
  }

  const pubKey = readPublicKey();
  const toml = [
    '[options]',
    `custom-rendezvous-server = '${SERVER_META.id_server}'`,
    `relay-server = '${SERVER_META.relay_server}'`,
    `api-server = '${SERVER_META.api_server}'`,
    `key = '${pubKey}'`,
    `preset-address-book-name = '${tenant.code}'`,
    `preset-device-group-name = '${tenant.name}'`,
    "approve-mode = 'both'",
    "direct-server = 'N'",
  ].join('\n');

  const psCommand = [
    `$env:ONLIDESK_SERVER = '${SERVER_META.id_server}'`,
    `$env:ONLIDESK_API = '${SERVER_META.api_server}'`,
    `$env:ONLIDESK_KEY = '${pubKey}'`,
    `# Tenant: ${tenant.name} (${tenant.code})`,
    `iwr -useb https://raw.githubusercontent.com/onlitec/OnliDeskRemote/master/instalar-onlidesk.ps1 -OutFile $env:TEMP\\instalar-onlidesk.ps1; powershell -ExecutionPolicy Bypass -File $env:TEMP\\instalar-onlidesk.ps1`,
  ].join('; ');

  res.json({
    tenant,
    server: { ...SERVER_META, public_key: pubKey },
    toml,
    psCommand,
  });
});

// Static Web Console
app.use(express.static(path.join(__dirname, '..', 'public')));
app.get('*', (_req, res) => {
  res.sendFile(path.join(__dirname, '..', 'public', 'index.html'));
});

app.listen(PORT, '0.0.0.0', () => {
  const synced = syncHbbsPeers();
  console.log(`[OnliDesk API] Listening on :${PORT} (synced ${synced} hbbs peers)`);
});
