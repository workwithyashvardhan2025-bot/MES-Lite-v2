// MES-Lite: simple multi-tenant MES / ERP-lite
// Work orders, inventory (stock ledger), quality records (inspections + NCRs)
const express = require('express');
const { DatabaseSync } = require('node:sqlite'); // built into Node 22.5+, no native build needed
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');

const PORT = process.env.PORT || 3000;
if (process.env.NODE_ENV === 'production' && !process.env.JWT_SECRET && !process.argv.includes('--backup')) {
  throw new Error('JWT_SECRET must be set when NODE_ENV=production');
}
const SECRET = process.env.JWT_SECRET || crypto.randomBytes(32).toString('hex');
if (!process.env.JWT_SECRET) console.warn('WARNING: JWT_SECRET not set; sessions reset on restart. Set it in production.');

const DB_PATH = process.env.DB_PATH || path.join(__dirname, 'data.db');
const BACKUP_DIR = process.env.BACKUP_DIR || path.join(path.dirname(DB_PATH), 'backups');
const BACKUP_KEEP = Math.max(1, Number(process.env.BACKUP_KEEP || 14));
const db = new DatabaseSync(DB_PATH);
db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;');
// minimal transaction helper (node:sqlite has none): returns a function that runs fn atomically
db.transaction = (fn) => (...args) => {
  db.exec('BEGIN IMMEDIATE');
  try { const r = fn(...args); db.exec('COMMIT'); return r; }
  catch (e) { db.exec('ROLLBACK'); throw e; }
};

db.exec(`
CREATE TABLE IF NOT EXISTS orgs (
  id INTEGER PRIMARY KEY, name TEXT NOT NULL, created_at TEXT DEFAULT CURRENT_TIMESTAMP
);
CREATE TABLE IF NOT EXISTS users (
  id INTEGER PRIMARY KEY, org_id INTEGER NOT NULL REFERENCES orgs(id),
  name TEXT NOT NULL, email TEXT NOT NULL UNIQUE, password_hash TEXT NOT NULL,
  role TEXT NOT NULL CHECK(role IN ('owner','admin','planner','operator','quality')),
  active INTEGER NOT NULL DEFAULT 1, lang TEXT NOT NULL DEFAULT 'en',
  token_version INTEGER NOT NULL DEFAULT 1,
  created_at TEXT DEFAULT CURRENT_TIMESTAMP
);
CREATE TABLE IF NOT EXISTS items (
  id INTEGER PRIMARY KEY, org_id INTEGER NOT NULL REFERENCES orgs(id),
  sku TEXT NOT NULL, name TEXT NOT NULL, uom TEXT NOT NULL DEFAULT 'pcs',
  type TEXT NOT NULL CHECK(type IN ('raw','wip','finished')) DEFAULT 'raw',
  reorder_point REAL NOT NULL DEFAULT 0, active INTEGER NOT NULL DEFAULT 1,
  UNIQUE(org_id, sku)
);
CREATE TABLE IF NOT EXISTS bom_lines (
  id INTEGER PRIMARY KEY, org_id INTEGER NOT NULL REFERENCES orgs(id),
  parent_id INTEGER NOT NULL REFERENCES items(id),
  component_id INTEGER NOT NULL REFERENCES items(id),
  qty REAL NOT NULL CHECK(qty > 0)
);
CREATE TABLE IF NOT EXISTS stock_movements (
  id INTEGER PRIMARY KEY, org_id INTEGER NOT NULL REFERENCES orgs(id),
  item_id INTEGER NOT NULL REFERENCES items(id),
  type TEXT NOT NULL CHECK(type IN ('receipt','issue','adjust','consume','produce')),
  qty REAL NOT NULL, lot TEXT, note TEXT, wo_id INTEGER, po_id INTEGER, shipment_id INTEGER,
  user_id INTEGER, created_at TEXT DEFAULT CURRENT_TIMESTAMP
);
CREATE TABLE IF NOT EXISTS work_orders (
  id INTEGER PRIMARY KEY, org_id INTEGER NOT NULL REFERENCES orgs(id),
  seq INTEGER NOT NULL, number TEXT NOT NULL,
  item_id INTEGER NOT NULL REFERENCES items(id), qty REAL NOT NULL CHECK(qty > 0),
  status TEXT NOT NULL DEFAULT 'planned'
    CHECK(status IN ('planned','released','in_progress','completed','cancelled')),
  due_date TEXT, notes TEXT, produced_qty REAL NOT NULL DEFAULT 0, scrap_qty REAL NOT NULL DEFAULT 0,
  lot TEXT, created_by INTEGER, created_at TEXT DEFAULT CURRENT_TIMESTAMP,
  started_at TEXT, completed_at TEXT,
  UNIQUE(org_id, seq)
);
CREATE TABLE IF NOT EXISTS inspections (
  id INTEGER PRIMARY KEY, org_id INTEGER NOT NULL REFERENCES orgs(id),
  type TEXT NOT NULL CHECK(type IN ('incoming','in_process','final')),
  item_id INTEGER REFERENCES items(id), wo_id INTEGER REFERENCES work_orders(id),
  lot TEXT, result TEXT NOT NULL CHECK(result IN ('pass','fail')),
  measurements TEXT, notes TEXT, inspector_id INTEGER, created_at TEXT DEFAULT CURRENT_TIMESTAMP
);
CREATE TABLE IF NOT EXISTS ncrs (
  id INTEGER PRIMARY KEY, org_id INTEGER NOT NULL REFERENCES orgs(id),
  seq INTEGER NOT NULL, number TEXT NOT NULL,
  title TEXT NOT NULL, description TEXT, severity TEXT NOT NULL CHECK(severity IN ('minor','major','critical')) DEFAULT 'minor',
  status TEXT NOT NULL CHECK(status IN ('open','closed')) DEFAULT 'open',
  item_id INTEGER REFERENCES items(id), wo_id INTEGER REFERENCES work_orders(id),
  inspection_id INTEGER REFERENCES inspections(id),
  corrective_action TEXT, created_by INTEGER, created_at TEXT DEFAULT CURRENT_TIMESTAMP,
  closed_by INTEGER, closed_at TEXT, UNIQUE(org_id, seq)
);
CREATE TABLE IF NOT EXISTS lot_quality (
  id INTEGER PRIMARY KEY, org_id INTEGER NOT NULL REFERENCES orgs(id),
  item_id INTEGER NOT NULL REFERENCES items(id), lot TEXT NOT NULL,
  status TEXT NOT NULL CHECK(status IN ('pending_inspection','on_hold','released','rejected')) DEFAULT 'pending_inspection',
  hold_reason TEXT, updated_by INTEGER, updated_at TEXT DEFAULT CURRENT_TIMESTAMP,
  UNIQUE(org_id,item_id,lot)
);
CREATE TABLE IF NOT EXISTS suppliers (
  id INTEGER PRIMARY KEY, org_id INTEGER NOT NULL REFERENCES orgs(id),
  name TEXT NOT NULL, code TEXT, email TEXT, phone TEXT, notes TEXT,
  active INTEGER NOT NULL DEFAULT 1, created_at TEXT DEFAULT CURRENT_TIMESTAMP,
  UNIQUE(org_id, name)
);
CREATE TABLE IF NOT EXISTS purchase_orders (
  id INTEGER PRIMARY KEY, org_id INTEGER NOT NULL REFERENCES orgs(id),
  seq INTEGER NOT NULL, number TEXT NOT NULL,
  supplier_id INTEGER NOT NULL REFERENCES suppliers(id),
  status TEXT NOT NULL DEFAULT 'draft'
    CHECK(status IN ('draft','ordered','partial','received','cancelled')),
  expected_date TEXT, notes TEXT, created_by INTEGER,
  created_at TEXT DEFAULT CURRENT_TIMESTAMP, ordered_at TEXT, received_at TEXT,
  UNIQUE(org_id, seq)
);
CREATE TABLE IF NOT EXISTS po_lines (
  id INTEGER PRIMARY KEY, org_id INTEGER NOT NULL REFERENCES orgs(id),
  po_id INTEGER NOT NULL REFERENCES purchase_orders(id),
  item_id INTEGER NOT NULL REFERENCES items(id),
  qty REAL NOT NULL CHECK(qty > 0), received_qty REAL NOT NULL DEFAULT 0,
  unit_cost REAL NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS customers (
  id INTEGER PRIMARY KEY, org_id INTEGER NOT NULL REFERENCES orgs(id),
  name TEXT NOT NULL, code TEXT, email TEXT, phone TEXT, address TEXT, notes TEXT,
  active INTEGER NOT NULL DEFAULT 1, created_at TEXT DEFAULT CURRENT_TIMESTAMP,
  UNIQUE(org_id, name)
);
CREATE TABLE IF NOT EXISTS shipments (
  id INTEGER PRIMARY KEY, org_id INTEGER NOT NULL REFERENCES orgs(id),
  seq INTEGER NOT NULL, number TEXT NOT NULL,
  customer_id INTEGER NOT NULL REFERENCES customers(id),
  status TEXT NOT NULL DEFAULT 'draft' CHECK(status IN ('draft','shipped','cancelled')),
  ship_date TEXT, tracking TEXT, notes TEXT, created_by INTEGER,
  created_at TEXT DEFAULT CURRENT_TIMESTAMP, shipped_at TEXT,
  UNIQUE(org_id, seq)
);
CREATE TABLE IF NOT EXISTS shipment_lines (
  id INTEGER PRIMARY KEY, org_id INTEGER NOT NULL REFERENCES orgs(id),
  shipment_id INTEGER NOT NULL REFERENCES shipments(id),
  item_id INTEGER NOT NULL REFERENCES items(id),
  qty REAL NOT NULL CHECK(qty > 0), lot TEXT
);
CREATE TABLE IF NOT EXISTS audit_log (
  id INTEGER PRIMARY KEY, org_id INTEGER NOT NULL, user_id INTEGER,
  entity TEXT NOT NULL, entity_id INTEGER, action TEXT NOT NULL, detail TEXT,
  created_at TEXT DEFAULT CURRENT_TIMESTAMP
);
CREATE TABLE IF NOT EXISTS company_goals (
  id INTEGER PRIMARY KEY, org_id INTEGER NOT NULL REFERENCES orgs(id),
  metric TEXT NOT NULL, title TEXT NOT NULL, target_value REAL NOT NULL,
  unit TEXT NOT NULL, created_by INTEGER REFERENCES users(id),
  created_at TEXT DEFAULT CURRENT_TIMESTAMP,
  UNIQUE(org_id, metric)
);
CREATE TABLE IF NOT EXISTS password_resets (
  id INTEGER PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id),
  token_hash TEXT NOT NULL UNIQUE,
  expires_at INTEGER NOT NULL,
  used_at TEXT,
  created_at TEXT DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS idx_items_org ON items(org_id);
CREATE INDEX IF NOT EXISTS idx_mov_item ON stock_movements(org_id, item_id);
CREATE INDEX IF NOT EXISTS idx_wo_org ON work_orders(org_id, status);
CREATE INDEX IF NOT EXISTS idx_bom_parent ON bom_lines(org_id, parent_id);
CREATE INDEX IF NOT EXISTS idx_po_org ON purchase_orders(org_id, status);
CREATE INDEX IF NOT EXISTS idx_ship_org ON shipments(org_id, status);
CREATE INDEX IF NOT EXISTS idx_goals_org ON company_goals(org_id);
CREATE INDEX IF NOT EXISTS idx_pwd_resets_user ON password_resets(user_id);
`);
// non-destructive migrations for existing SQLite databases
const movCols = new Set(db.prepare('PRAGMA table_info(stock_movements)').all().map((c) => c.name));
for (const col of ['po_id', 'shipment_id']) {
  if (!movCols.has(col)) db.exec(`ALTER TABLE stock_movements ADD COLUMN ${col} INTEGER`);
}
const usersSql = (db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='users'").get() || {}).sql || '';
const userCols = new Set(db.prepare('PRAGMA table_info(users)').all().map((c) => c.name));
if (!usersSql.includes("'owner'") || !userCols.has('lang')) {
  const hasLang = userCols.has('lang');
  const hasTv = userCols.has('token_version');
  const hasGsub = userCols.has('google_sub');
  db.exec('PRAGMA foreign_keys = OFF;');
  const migrateUsers = db.transaction(() => {
    db.exec(`
      CREATE TABLE users_new (
        id INTEGER PRIMARY KEY, org_id INTEGER NOT NULL REFERENCES orgs(id),
        name TEXT NOT NULL, email TEXT NOT NULL UNIQUE, password_hash TEXT NOT NULL,
        role TEXT NOT NULL CHECK(role IN ('owner','admin','planner','operator','quality')),
        active INTEGER NOT NULL DEFAULT 1, lang TEXT NOT NULL DEFAULT 'en',
        token_version INTEGER NOT NULL DEFAULT 1, google_sub TEXT,
        created_at TEXT DEFAULT CURRENT_TIMESTAMP
      );
      INSERT INTO users_new (id,org_id,name,email,password_hash,role,active,lang,token_version,google_sub,created_at)
        SELECT id,org_id,name,email,password_hash,role,active,${hasLang ? "COALESCE(lang,'en')" : "'en'"},${hasTv ? 'COALESCE(token_version,1)' : '1'},${hasGsub ? 'google_sub' : 'NULL'},created_at FROM users;
      DROP TABLE users;
      ALTER TABLE users_new RENAME TO users;
    `);
    if (!usersSql.includes("'owner'")) {
      db.exec(`
        UPDATE users SET role='owner'
        WHERE id IN (
          SELECT MIN(id) FROM users WHERE role='admin'
          AND org_id NOT IN (SELECT org_id FROM users WHERE role='owner')
          GROUP BY org_id
        );
      `);
    }
  });
  try { migrateUsers(); } finally { db.exec('PRAGMA foreign_keys = ON;'); }
} else {
  if (!userCols.has('token_version')) db.exec('ALTER TABLE users ADD COLUMN token_version INTEGER NOT NULL DEFAULT 1');
  if (!userCols.has('google_sub')) db.exec('ALTER TABLE users ADD COLUMN google_sub TEXT');
}
db.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_users_google_sub ON users(google_sub) WHERE google_sub IS NOT NULL');

function ensureColumns(table, defs) {
  const existing = new Set(db.prepare(`PRAGMA table_info(${table})`).all().map((c) => c.name));
  for (const [col, ddl] of defs) {
    if (!existing.has(col)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${ddl}`);
  }
}
ensureColumns('orgs', [['gstin', 'gstin TEXT'], ['address', 'address TEXT'], ['phone', 'phone TEXT']]);
ensureColumns('items', [['unit_price', 'unit_price REAL NOT NULL DEFAULT 0']]);
ensureColumns('customers', [['gstin', 'gstin TEXT']]);
ensureColumns('shipments', [
  ['invoice_number', 'invoice_number TEXT'],
  ['invoice_date', 'invoice_date TEXT'],
  ['payment_terms', 'payment_terms TEXT'],
  ['shipping_charge', 'shipping_charge REAL NOT NULL DEFAULT 0'],
  ['tax_label', "tax_label TEXT NOT NULL DEFAULT 'GST'"],
]);
ensureColumns('shipment_lines', [
  ['unit_price', 'unit_price REAL NOT NULL DEFAULT 0'],
  ['discount_pct', 'discount_pct REAL NOT NULL DEFAULT 0'],
  ['tax_rate', 'tax_rate REAL NOT NULL DEFAULT 0'],
]);
db.exec("UPDATE shipments SET invoice_number='INV-' || printf('%05d', seq) WHERE invoice_number IS NULL");

// ---------- helpers ----------
class HttpError extends Error { constructor(status, msg) { super(msg); this.status = status; } }
const bad = (msg) => new HttpError(400, msg);
const wrap = (fn) => (req, res, next) => {
  try {
    const r = fn(req, res);
    if (r && typeof r.then === 'function') {
      r.then((val) => { if (val !== undefined && !res.headersSent) res.json(val); }, next);
    } else if (r !== undefined && !res.headersSent) {
      res.json(r);
    }
  } catch (e) { next(e); }
};
const posNum = (v, name) => { const n = Number(v); if (!Number.isFinite(n) || n <= 0) throw bad(`${name} must be a positive number`); return n; };
const nonNegNum = (v, name, def = 0) => {
  if (v === undefined || v === null || v === '') return def;
  const n = Number(v);
  if (!Number.isFinite(n) || n < 0) throw bad(`${name} must be 0 or more`);
  return n;
};
const pctNum = (v, name, def = 0) => {
  const n = nonNegNum(v, name, def);
  if (n > 100) throw bad(`${name} must be between 0 and 100`);
  return n;
};
const round2 = (n) => Math.round((Number(n || 0) + Number.EPSILON) * 100) / 100;
const str = (v, name, req = true) => { v = (v ?? '').toString().trim(); if (req && !v) throw bad(`${name} is required`); return v || null; };
const paginate = (req, def = 200, max = 500) => ({
  limit: Math.min(max, Math.max(1, Number(req.query.limit) || def)),
  offset: Math.max(0, Number(req.query.offset) || 0),
});
const likeParam = (q) => {
  const s = (q ?? '').toString().trim();
  return s ? '%' + s.replace(/[\\%_]/g, (c) => '\\' + c) + '%' : null;
};
const audit = (req, entity, id, action, detail) =>
  db.prepare('INSERT INTO audit_log (org_id,user_id,entity,entity_id,action,detail) VALUES (?,?,?,?,?,?)')
    .run(req.user.org_id, req.user.id, entity, id, action, detail ? JSON.stringify(detail) : null);

const onHand = (orgId, itemId) =>
  db.prepare('SELECT COALESCE(SUM(qty),0) AS q FROM stock_movements WHERE org_id=? AND item_id=?').get(orgId, itemId).q;

const availableOnHand = (orgId, itemId) => db.prepare(`SELECT COALESCE(SUM(m.qty),0) AS q FROM stock_movements m
  WHERE m.org_id=? AND m.item_id=? AND NOT EXISTS (
    SELECT 1 FROM lot_quality q WHERE q.org_id=m.org_id AND q.item_id=m.item_id AND q.lot IS m.lot AND q.status IN ('on_hold','rejected'))`).get(orgId, itemId).q;

// Take `qty` of an item out of stock, lot by lot. With preferredLot (or exactLot=true), only that lot is used;
// otherwise oldest lots go first (FIFO by first receipt). Returns [{lot, qty}] slices; throws if short.
const EPS = 1e-9;
function eligibleLots(orgId, itemId) {
  const rows = db.prepare(`SELECT lot, SUM(qty) AS bal, MIN(id) AS first_id FROM stock_movements
    WHERE org_id=? AND item_id=? GROUP BY lot HAVING SUM(qty) > 0 ORDER BY first_id`).all(orgId, itemId);
  const eligible = rows.filter((r) => !db.prepare("SELECT 1 FROM lot_quality WHERE org_id=? AND item_id=? AND lot IS ? AND status IN ('on_hold','rejected')").get(orgId, itemId, r.lot));
  return { rows, eligible };
}
function allocate(orgId, item, qty, preferredLot, exactLot = false) {
  const { rows, eligible } = eligibleLots(orgId, item.id);
  const matchLot = (r) => (exactLot ? r.lot === (preferredLot ?? null) : (!preferredLot || r.lot === preferredLot));
  const pool = eligible.filter(matchLot);
  const avail = pool.reduce((s, r) => s + r.bal, 0);
  if (avail < qty - EPS) {
    // say so when stock exists but is blocked by a quality hold, instead of just "have 0"
    const held = rows.filter((r) => !eligible.includes(r) && matchLot(r)).reduce((s, r) => s + r.bal, 0);
    const holdNote = held > EPS ? ` (${held} more is on quality hold and cannot be used)` : '';
    const lotLabel = preferredLot ? `lot ${preferredLot}` : 'unlabelled stock';
    throw bad((preferredLot || exactLot)
      ? `Not enough ${item.sku} in ${lotLabel}: need ${qty}, have ${avail}${holdNote}`
      : `Not enough ${item.sku}: need ${qty}, have ${avail}${holdNote}`);
  }
  const slices = []; let left = qty;
  for (const r of pool) {
    if (left <= EPS) break;
    const take = Math.min(r.bal, left);
    slices.push({ lot: r.lot, qty: take }); left -= take;
  }
  return slices;
}

const getItem = (orgId, id) => {
  const it = db.prepare('SELECT * FROM items WHERE id=? AND org_id=?').get(id, orgId);
  if (!it) throw new HttpError(404, 'Item not found');
  return it;
};
const getWO = (orgId, id) => {
  const wo = db.prepare('SELECT * FROM work_orders WHERE id=? AND org_id=?').get(id, orgId);
  if (!wo) throw new HttpError(404, 'Work order not found');
  return wo;
};
const optItem = (orgId, id) => { if (id == null || id === '') return null; return getItem(orgId, Number(id)).id; };
const optWO = (orgId, id) => { if (id == null || id === '') return null; return getWO(orgId, Number(id)).id; };

const auth = (req, res, next) => {
  const h = req.headers.authorization || '';
  if (!h.startsWith('Bearer ')) return res.status(401).json({ error: 'Not authenticated' });
  try {
    const p = jwt.verify(h.slice(7), SECRET);
    // re-read the user so deactivation, role changes, and logout-all apply immediately
    const u = db.prepare('SELECT id, org_id, name, email, role, active, lang, token_version FROM users WHERE id=?').get(p.uid);
    if (!u || !u.active) return res.status(401).json({ error: 'Account disabled' });
    if (Number(p.tv) !== Number(u.token_version)) return res.status(401).json({ error: 'Session revoked' });
    req.user = u; next();
  } catch { res.status(401).json({ error: 'Invalid session' }); }
};
const role = (...roles) => (req, res, next) =>
  (['owner', 'admin'].includes(req.user.role) || roles.includes(req.user.role)) ? next() : res.status(403).json({ error: 'Not allowed for your role' });
const ownerOnly = (req, res, next) =>
  (req.user.role === 'owner' ? next() : res.status(403).json({ error: 'Owner access required' }));

const sign = (u) => jwt.sign({ uid: u.id, tv: u.token_version ?? 1 }, SECRET, { expiresIn: '12h' });
const ROLES = ['owner', 'admin', 'planner', 'operator', 'quality'];
const LANGS = ['en', 'hi', 'mr', 'gu', 'ta', 'es'];

// ---------- app ----------
const app = express();
if (process.env.TRUST_PROXY) {
  app.set('trust proxy', process.env.TRUST_PROXY === 'true' ? true : (Number(process.env.TRUST_PROXY) || process.env.TRUST_PROXY));
}
app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'same-origin');
  res.setHeader('Cross-Origin-Opener-Policy', 'same-origin-allow-popups');
  res.setHeader(
    'Content-Security-Policy',
    "default-src 'self'; script-src 'self' https://accounts.google.com; style-src 'self' 'unsafe-inline' https://accounts.google.com; img-src 'self' data: https:; connect-src 'self' https://accounts.google.com; frame-src 'self' https://accounts.google.com; frame-ancestors 'none'; base-uri 'self'"
  );
  next();
});
app.use(express.json({ limit: '8mb' })); // CSV imports & compressed bill photos/voice clips
app.use(express.static(path.join(__dirname, 'public')));

app.get('/health', (req, res) => {
  try {
    db.prepare('SELECT 1').get();
    res.json({ ok: true, uptime: Math.round(process.uptime()) });
  } catch {
    res.status(500).json({ ok: false });
  }
});

// simple in-memory auth rate limit (per key, 15-minute sliding window)
const RATE_WINDOW_MS = 15 * 60 * 1000;
const attempts = new Map();
const pruneAttempts = (now) => {
  for (const [k, ts] of attempts) {
    const fresh = ts.filter((t) => now - t < RATE_WINDOW_MS);
    if (fresh.length) attempts.set(k, fresh); else attempts.delete(k);
  }
};
const limited = (key, max = 10) => {
  const now = Date.now();
  if (attempts.size > 1000) pruneAttempts(now);
  const a = (attempts.get(key) || []).filter((t) => now - t < RATE_WINDOW_MS);
  if (a.length) attempts.set(key, a); else attempts.delete(key);
  return a.length >= max;
};
const recordAttempt = (key) => {
  const now = Date.now();
  const a = (attempts.get(key) || []).filter((t) => now - t < RATE_WINDOW_MS);
  a.push(now);
  attempts.set(key, a);
};

// ----- auth -----
const sha256 = (s) => crypto.createHash('sha256').update(String(s)).digest('hex');
const RESET_TTL_MS = 30 * 60 * 1000;
const getGoogleClientId = () => (process.env.GOOGLE_CLIENT_ID || '').trim() || null;
const hasEmailProvider = () => Boolean((process.env.RESEND_API_KEY || '').trim() || (process.env.EMAIL_WEBHOOK_URL || '').trim());

function getPublicOrigin(req) {
  const origin = req.get('origin');
  if (origin && /^https?:\/\/[^/\s]+$/i.test(origin)) return origin;
  const host = req.get('host');
  if (host) return `${req.protocol}://${host}`;
  return `http://localhost:${PORT}`;
}

async function sendResetEmail({ to, name, resetUrl, token }) {
  const resendKey = (process.env.RESEND_API_KEY || '').trim();
  const webhookUrl = (process.env.EMAIL_WEBHOOK_URL || '').trim();
  if (resendKey) {
    const r = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${resendKey}` },
      body: JSON.stringify({
        from: (process.env.EMAIL_FROM || '').trim() || 'MES-Lite <onboarding@resend.dev>',
        to: [to],
        subject: 'Reset your MES-Lite password',
        text: `Hi ${name},\n\nUse this link to reset your MES-Lite password (valid for 30 minutes):\n${resetUrl}\n\nReset code: ${token}\n\nIf you did not request this, you can ignore this email.`,
      }),
      signal: AbortSignal.timeout(10000),
    });
    if (!r.ok) {
      const err = await r.json().catch(() => ({}));
      throw new Error(`Email delivery failed (${r.status}${err?.message ? `: ${err.message}` : ''})`);
    }
    return true;
  }
  if (webhookUrl) {
    const r = await fetch(webhookUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ type: 'password_reset', to, name, reset_url: resetUrl, token }),
      signal: AbortSignal.timeout(10000),
    });
    if (!r.ok) throw new Error(`Email webhook failed (${r.status})`);
    return true;
  }
  return false;
}

const googleCertsCache = { keys: new Map(), expiresAt: 0 };

async function getGooglePublicKey(kid) {
  const now = Date.now();
  if (!googleCertsCache.keys.has(kid) || now >= googleCertsCache.expiresAt) {
    const r = await fetch('https://www.googleapis.com/oauth2/v3/certs', { signal: AbortSignal.timeout(10000) });
    if (!r.ok) throw new HttpError(502, `Could not fetch Google signing certificates (${r.status})`);
    const cc = r.headers.get('cache-control') || '';
    const maxAgeMatch = cc.match(/max-age=(\d+)/i);
    const ttlMs = (maxAgeMatch ? Number(maxAgeMatch[1]) : 3600) * 1000;
    const data = await r.json().catch(() => ({}));
    const nextKeys = new Map();
    for (const jwk of data.keys || []) {
      if (jwk.kid) nextKeys.set(jwk.kid, crypto.createPublicKey({ key: jwk, format: 'jwk' }));
    }
    googleCertsCache.keys = nextKeys;
    googleCertsCache.expiresAt = now + ttlMs;
  }
  return googleCertsCache.keys.get(kid) || null;
}

async function verifyGoogleIdToken(credential, clientId) {
  const decoded = jwt.decode(String(credential || ''), { complete: true });
  const kid = decoded?.header?.kid;
  if (!kid) throw new HttpError(401, 'Invalid Google credential');
  const pubKey = await getGooglePublicKey(kid);
  if (!pubKey) throw new HttpError(401, 'Unrecognized Google signing key');
  let payload;
  try {
    payload = jwt.verify(String(credential), pubKey, {
      algorithms: ['RS256'],
      audience: clientId,
      issuer: ['https://accounts.google.com', 'accounts.google.com'],
    });
  } catch {
    throw new HttpError(401, 'Google token verification failed or expired');
  }
  const emailVerified = payload?.email_verified === true || payload?.email_verified === 'true';
  const email = String(payload?.email || '').trim().toLowerCase();
  const sub = String(payload?.sub || '').trim();
  if (!sub || !email || !emailVerified) throw new HttpError(401, 'Google account email must be verified');
  return { sub, email, name: String(payload?.name || '').trim() };
}

function createPasswordResetForUser(userId) {
  const token = crypto.randomBytes(24).toString('hex');
  const expiresAt = Date.now() + RESET_TTL_MS;
  db.prepare('UPDATE password_resets SET used_at=COALESCE(used_at, CURRENT_TIMESTAMP) WHERE user_id=? AND used_at IS NULL').run(userId);
  db.prepare('INSERT INTO password_resets (user_id, token_hash, expires_at) VALUES (?,?,?)').run(userId, sha256(token), expiresAt);
  return { token, expiresAt };
}

app.get('/api/auth/config', wrap(() => ({
  allow_public_signup: process.env.ALLOW_PUBLIC_SIGNUP !== 'false',
  google_client_id: getGoogleClientId(),
  email_reset_enabled: hasEmailProvider(),
})));

app.post('/api/auth/register', wrap((req, res) => {
  if (process.env.ALLOW_PUBLIC_SIGNUP === 'false') {
    throw new HttpError(403, 'Public registration is disabled. Ask an owner or admin to create your account.');
  }
  const key = 'reg|' + req.ip;
  if (limited(key, 10)) throw new HttpError(429, 'Too many attempts. Try again later.');
  recordAttempt(key);
  const org = str(req.body.org_name, 'Company name'), name = str(req.body.name, 'Name');
  const email = str(req.body.email, 'Email').toLowerCase(), pw = (req.body.password || '').toString();
  const lang = LANGS.includes(req.body.lang) ? req.body.lang : 'en';
  if (!/^\S+@\S+\.\S+$/.test(email)) throw bad('Invalid email');
  if (pw.length < 8) throw bad('Password must be at least 8 characters');
  if (db.prepare('SELECT 1 FROM users WHERE email=?').get(email)) throw bad('Email already registered');
  const tx = db.transaction(() => {
    const orgId = db.prepare('INSERT INTO orgs (name) VALUES (?)').run(org).lastInsertRowid;
    const uid = db.prepare('INSERT INTO users (org_id,name,email,password_hash,role,lang) VALUES (?,?,?,?,?,?)')
      .run(orgId, name, email, bcrypt.hashSync(pw, 10), 'owner', lang).lastInsertRowid;
    return db.prepare('SELECT id,org_id,name,email,role,lang,token_version FROM users WHERE id=?').get(uid);
  });
  const u = tx();
  return { token: sign(u), user: { id: u.id, org_id: u.org_id, name: u.name, email: u.email, role: u.role, lang: u.lang } };
}));

app.post('/api/auth/login', wrap((req) => {
  const email = (req.body.email || '').toString().trim().toLowerCase();
  const key = 'login|' + req.ip + '|' + email;
  if (limited(key, 10)) throw new HttpError(429, 'Too many attempts. Try again later.');
  const u = db.prepare('SELECT * FROM users WHERE email=?').get(email);
  if (u && u.password_hash === '!GOOGLE_ONLY!') {
    recordAttempt(key);
    throw new HttpError(401, 'This account uses Google Sign-In. Click Continue with Google, or use Forgot password to set a password.');
  }
  if (!u || !u.active || !bcrypt.compareSync((req.body.password || '').toString(), u.password_hash)) {
    recordAttempt(key); throw new HttpError(401, 'Invalid email or password');
  }
  return { token: sign(u), user: { id: u.id, org_id: u.org_id, name: u.name, email: u.email, role: u.role, lang: u.lang || 'en' } };
}));

app.post('/api/auth/forgot-password', wrap(async (req) => {
  const email = str(req.body.email, 'Email').toLowerCase();
  if (!/^\S+@\S+\.\S+$/.test(email)) throw bad('Invalid email');
  const key = 'fp|' + req.ip + '|' + email;
  if (limited(key, 6)) throw new HttpError(429, 'Too many reset requests. Try again later.');
  recordAttempt(key);

  const u = db.prepare('SELECT id, org_id, name, email, active FROM users WHERE email=?').get(email);
  const emailConfigured = hasEmailProvider();
  if (u && u.active) {
    const { token } = createPasswordResetForUser(u.id);
    const resetUrl = `${getPublicOrigin(req)}/#/reset-password?token=${token}`;
    if (emailConfigured) {
      await sendResetEmail({ to: u.email, name: u.name, resetUrl, token });
    }
    db.prepare('INSERT INTO audit_log (org_id,user_id,entity,entity_id,action,detail) VALUES (?,?,?,?,?,?)')
      .run(u.org_id, u.id, 'user', u.id, 'password_reset_requested', JSON.stringify({ email_sent: emailConfigured }));
  }

  return {
    ok: true,
    email_sent: emailConfigured,
    message: emailConfigured
      ? 'If an active account matches that email, a password reset link has been sent (valid for 30 minutes).'
      : 'Email delivery is not configured on this server. A reset request was logged—ask your workspace Owner or Admin to generate a reset link from Team, or enter a reset code below.',
  };
}));

app.post('/api/auth/reset-password', wrap((req) => {
  let token = str(req.body.token, 'Reset code');
  const tokenMatch = token.match(/[?&]token=([a-z0-9]+)/i);
  if (tokenMatch) token = tokenMatch[1];
  const next = (req.body.new_password || '').toString();
  if (next.length < 8) throw bad('New password must be at least 8 characters');
  const key = 'rp|' + req.ip;
  if (limited(key, 10)) throw new HttpError(429, 'Too many attempts. Try again later.');

  const row = db.prepare(`
    SELECT pr.id, pr.user_id, u.org_id, u.active
    FROM password_resets pr JOIN users u ON u.id=pr.user_id
    WHERE pr.token_hash=? AND pr.used_at IS NULL AND pr.expires_at > ?
  `).get(sha256(token), Date.now());
  if (!row || !row.active) {
    recordAttempt(key);
    throw bad('Invalid or expired reset code');
  }
  const hash = bcrypt.hashSync(next, 10);
  db.transaction(() => {
    db.prepare('UPDATE password_resets SET used_at=CURRENT_TIMESTAMP WHERE id=?').run(row.id);
    db.prepare('UPDATE users SET password_hash=?, token_version=token_version+1 WHERE id=?').run(hash, row.user_id);
    db.prepare('INSERT INTO audit_log (org_id,user_id,entity,entity_id,action,detail) VALUES (?,?,?,?,?,?)')
      .run(row.org_id, row.user_id, 'user', row.user_id, 'password_reset', null);
  })();
  return { ok: true, message: 'Password updated. You can now log in with your new password.' };
}));

app.post('/api/auth/google', wrap(async (req) => {
  const clientId = getGoogleClientId();
  if (!clientId) throw new HttpError(503, 'Google Sign-In is not configured on this server (set GOOGLE_CLIENT_ID).');
  const key = 'gauth|' + req.ip;
  if (limited(key, 20)) throw new HttpError(429, 'Too many attempts. Try again later.');
  recordAttempt(key);

  const g = await verifyGoogleIdToken(req.body.credential, clientId);
  const existing = db.prepare('SELECT * FROM users WHERE google_sub=? OR email=?').get(g.sub, g.email);
  if (existing) {
    if (!existing.active) throw new HttpError(403, 'Account is disabled. Contact your workspace owner or admin.');
    if (existing.google_sub && existing.google_sub !== g.sub) {
      throw new HttpError(403, 'This email is already linked to another Google account.');
    }
    if (!existing.google_sub) {
      db.prepare('UPDATE users SET google_sub=? WHERE id=?').run(g.sub, existing.id);
    }
    return {
      token: sign(existing),
      user: { id: existing.id, org_id: existing.org_id, name: existing.name, email: existing.email, role: existing.role, lang: existing.lang || 'en' },
    };
  }

  if (process.env.ALLOW_PUBLIC_SIGNUP === 'false') {
    throw new HttpError(403, 'Public registration is disabled. Ask an owner or admin to create your account first.');
  }

  const orgName = str(req.body.org_name, 'Company name', false);
  const lang = LANGS.includes(req.body.lang) ? req.body.lang : 'en';
  if (!orgName) {
    const signupToken = jwt.sign(
      { purpose: 'google_signup', sub: g.sub, email: g.email, name: g.name || g.email.split('@')[0] },
      SECRET,
      { expiresIn: '15m' }
    );
    return { needs_signup: true, signup_token: signupToken, email: g.email, name: g.name || g.email.split('@')[0] };
  }

  const displayName = str(req.body.name, 'Your name', false) || g.name || g.email.split('@')[0];
  const u = db.transaction(() => {
    const orgId = db.prepare('INSERT INTO orgs (name) VALUES (?)').run(orgName).lastInsertRowid;
    const uid = db.prepare('INSERT INTO users (org_id,name,email,password_hash,role,lang,google_sub) VALUES (?,?,?,?,?,?,?)')
      .run(orgId, displayName, g.email, '!GOOGLE_ONLY!', 'owner', lang, g.sub).lastInsertRowid;
    return db.prepare('SELECT id,org_id,name,email,role,lang,token_version FROM users WHERE id=?').get(uid);
  })();
  return { token: sign(u), user: { id: u.id, org_id: u.org_id, name: u.name, email: u.email, role: u.role, lang: u.lang } };
}));

app.post('/api/auth/google/complete', wrap((req) => {
  if (process.env.ALLOW_PUBLIC_SIGNUP === 'false') {
    throw new HttpError(403, 'Public registration is disabled. Ask an owner or admin to create your account.');
  }
  let payload;
  try {
    payload = jwt.verify(String(req.body.signup_token || ''), SECRET);
  } catch {
    throw new HttpError(401, 'Google sign-up session expired. Please try Google sign-up again.');
  }
  if (!payload || payload.purpose !== 'google_signup' || !payload.sub || !payload.email) {
    throw new HttpError(401, 'Invalid Google sign-up session');
  }
  const email = String(payload.email).toLowerCase();
  if (db.prepare('SELECT 1 FROM users WHERE google_sub=? OR email=?').get(payload.sub, email)) {
    throw bad('This email is already registered. Please log in instead.');
  }
  const orgName = str(req.body.org_name, 'Company name');
  const displayName = str(req.body.name, 'Your name', false) || payload.name || email.split('@')[0];
  const lang = LANGS.includes(req.body.lang) ? req.body.lang : 'en';
  const u = db.transaction(() => {
    const orgId = db.prepare('INSERT INTO orgs (name) VALUES (?)').run(orgName).lastInsertRowid;
    const uid = db.prepare('INSERT INTO users (org_id,name,email,password_hash,role,lang,google_sub) VALUES (?,?,?,?,?,?,?)')
      .run(orgId, displayName, email, '!GOOGLE_ONLY!', 'owner', lang, payload.sub).lastInsertRowid;
    return db.prepare('SELECT id,org_id,name,email,role,lang,token_version FROM users WHERE id=?').get(uid);
  })();
  return { token: sign(u), user: { id: u.id, org_id: u.org_id, name: u.name, email: u.email, role: u.role, lang: u.lang } };
}));

app.get('/api/me', auth, wrap((req) => {
  const org = db.prepare('SELECT id, name, gstin, address, phone FROM orgs WHERE id=?').get(req.user.org_id);
  const { token_version, ...user } = req.user;
  return { user, org: org.name, org_billing: org };
}));

app.put('/api/org/billing', auth, role(), wrap((req) => {
  const cur = db.prepare('SELECT id, name, gstin, address, phone FROM orgs WHERE id=?').get(req.user.org_id);
  const name = req.body.name === undefined ? cur.name : str(req.body.name, 'Company name');
  const gstin = req.body.gstin === undefined ? cur.gstin : str(req.body.gstin, 'Tax ID / GSTIN', false);
  const address = req.body.address === undefined ? cur.address : str(req.body.address, 'Address', false);
  const phone = req.body.phone === undefined ? cur.phone : str(req.body.phone, 'Phone', false);
  db.prepare('UPDATE orgs SET name=?, gstin=?, address=?, phone=? WHERE id=?').run(name, gstin, address, phone, cur.id);
  audit(req, 'org', cur.id, 'update_billing', { name, gstin });
  return { ok: true, org_billing: { id: cur.id, name, gstin, address, phone } };
}));

app.put('/api/auth/language', auth, wrap((req) => {
  const lang = String(req.body.lang || '').trim();
  if (!LANGS.includes(lang)) throw bad('Unsupported language');
  db.prepare('UPDATE users SET lang=? WHERE id=?').run(lang, req.user.id);
  return { ok: true, lang };
}));

app.post('/api/auth/change-password', auth, wrap((req) => {
  const cur = (req.body.current_password || '').toString();
  const next = (req.body.new_password || '').toString();
  if (next.length < 8) throw bad('New password must be at least 8 characters');
  const u = db.prepare('SELECT id, password_hash FROM users WHERE id=?').get(req.user.id);
  if (!u || u.password_hash === '!GOOGLE_ONLY!') {
    throw bad('This account uses Google Sign-In. Use Forgot password or a reset link to set a local password.');
  }
  if (!bcrypt.compareSync(cur, u.password_hash)) throw bad('Current password is incorrect');
  db.prepare('UPDATE users SET password_hash=?, token_version=token_version+1 WHERE id=?').run(bcrypt.hashSync(next, 10), req.user.id);
  const updated = db.prepare('SELECT id, token_version FROM users WHERE id=?').get(req.user.id);
  audit(req, 'user', req.user.id, 'change_password');
  return { ok: true, token: sign(updated) };
}));

app.post('/api/auth/logout-all', auth, wrap((req) => {
  db.prepare('UPDATE users SET token_version=token_version+1 WHERE id=?').run(req.user.id);
  audit(req, 'user', req.user.id, 'logout_all');
  return { ok: true };
}));

// ----- users (owner / admin) -----
app.get('/api/users', auth, role(), wrap((req) => {
  const now = Date.now();
  return db.prepare(`
    SELECT u.id,u.name,u.email,u.role,u.active,u.lang,u.created_at,
      EXISTS(SELECT 1 FROM password_resets pr WHERE pr.user_id=u.id AND pr.used_at IS NULL AND pr.expires_at > ?) AS reset_requested
    FROM users u WHERE u.org_id=? ORDER BY u.id
  `).all(now, req.user.org_id);
}));

app.post('/api/users', auth, role(), wrap((req) => {
  const name = str(req.body.name, 'Name'), email = str(req.body.email, 'Email').toLowerCase();
  const r = req.body.role; if (!ROLES.includes(r)) throw bad('Invalid role');
  if (req.user.role === 'admin' && ['owner', 'admin'].includes(r)) {
    throw new HttpError(403, 'Only the owner can create owner or admin users');
  }
  const pw = (req.body.password || '').toString(); if (pw.length < 8) throw bad('Password must be at least 8 characters');
  if (!/^\S+@\S+\.\S+$/.test(email)) throw bad('Invalid email');
  if (db.prepare('SELECT 1 FROM users WHERE email=?').get(email)) throw bad('Email already registered');
  const id = db.prepare('INSERT INTO users (org_id,name,email,password_hash,role) VALUES (?,?,?,?,?)')
    .run(req.user.org_id, name, email, bcrypt.hashSync(pw, 10), r).lastInsertRowid;
  audit(req, 'user', id, 'create', { email, role: r });
  return { id };
}));

app.post('/api/users/:id/reset-link', auth, role(), wrap((req) => {
  const u = db.prepare('SELECT id, org_id, name, email, role, active FROM users WHERE id=? AND org_id=?').get(req.params.id, req.user.org_id);
  if (!u) throw new HttpError(404, 'User not found');
  if (!u.active) throw bad('Cannot reset password for a disabled user');
  if (req.user.role === 'admin' && ['owner', 'admin'].includes(u.role)) {
    throw new HttpError(403, 'Only the owner can reset owner or admin passwords');
  }
  const { token, expiresAt } = createPasswordResetForUser(u.id);
  const path = `/#/reset-password?token=${token}`;
  audit(req, 'user', u.id, 'admin_reset_link', { email: u.email });
  return { ok: true, token, path, url: `${getPublicOrigin(req)}${path}`, expires_at: expiresAt, expires_in_min: 30 };
}));

app.put('/api/users/:id', auth, role(), wrap((req) => {
  const u = db.prepare('SELECT * FROM users WHERE id=? AND org_id=?').get(req.params.id, req.user.org_id);
  if (!u) throw new HttpError(404, 'User not found');
  const r = req.body.role ?? u.role; if (!ROLES.includes(r)) throw bad('Invalid role');
  const active = req.body.active === undefined ? u.active : (req.body.active ? 1 : 0);
  if (u.id === req.user.id && (!active || r !== u.role)) throw bad('You cannot demote or disable yourself');
  if (req.user.role === 'admin' && (['owner', 'admin'].includes(u.role) || ['owner', 'admin'].includes(r))) {
    throw new HttpError(403, 'Only the owner can modify owner or admin accounts');
  }
  db.prepare('UPDATE users SET role=?, active=? WHERE id=?').run(r, active, u.id);
  audit(req, 'user', u.id, 'update', { role: r, active });
  return { ok: true };
}));

// ----- items -----
app.get('/api/items', auth, wrap((req) => {
  const params = [req.user.org_id]; let where = 'i.org_id=?';
  if (req.query.type) { where += ' AND i.type=?'; params.push(req.query.type); }
  const q = likeParam(req.query.q);
  if (q) { where += " AND (i.sku LIKE ? ESCAPE '\\' OR i.name LIKE ? ESCAPE '\\')"; params.push(q, q); }
  const { limit, offset } = paginate(req, 500, 1000);
  params.push(limit, offset);
  return db.prepare(`
    SELECT i.*, COALESCE((SELECT SUM(qty) FROM stock_movements m WHERE m.item_id=i.id AND m.org_id=i.org_id),0) AS on_hand
    FROM items i WHERE ${where} ORDER BY i.sku LIMIT ? OFFSET ?`).all(...params);
}));

const itemFields = (b) => {
  const type = b.type || 'raw'; if (!['raw', 'wip', 'finished'].includes(type)) throw bad('Invalid item type');
  const rp = Number(b.reorder_point ?? 0); if (!Number.isFinite(rp) || rp < 0) throw bad('Reorder point must be 0 or more');
  const unitPrice = nonNegNum(b.unit_price, 'Unit price', 0);
  return { sku: str(b.sku, 'SKU'), name: str(b.name, 'Name'), uom: str(b.uom || 'pcs', 'UoM'), type, reorder_point: rp, unit_price: unitPrice };
};

app.post('/api/items', auth, role('planner'), wrap((req) => {
  const f = itemFields(req.body);
  if (db.prepare('SELECT 1 FROM items WHERE org_id=? AND sku=?').get(req.user.org_id, f.sku)) throw bad('SKU already exists');
  const id = db.prepare('INSERT INTO items (org_id,sku,name,uom,type,reorder_point,unit_price) VALUES (?,?,?,?,?,?,?)')
    .run(req.user.org_id, f.sku, f.name, f.uom, f.type, f.reorder_point, f.unit_price).lastInsertRowid;
  audit(req, 'item', id, 'create', f);
  return { id };
}));

app.put('/api/items/:id', auth, role('planner'), wrap((req) => {
  const it = getItem(req.user.org_id, req.params.id);
  const f = itemFields({ ...it, ...req.body });
  const dup = db.prepare('SELECT 1 FROM items WHERE org_id=? AND sku=? AND id<>?').get(req.user.org_id, f.sku, it.id);
  if (dup) throw bad('SKU already exists');
  const active = req.body.active === undefined ? it.active : (req.body.active ? 1 : 0);
  db.prepare('UPDATE items SET sku=?,name=?,uom=?,type=?,reorder_point=?,unit_price=?,active=? WHERE id=?')
    .run(f.sku, f.name, f.uom, f.type, f.reorder_point, f.unit_price, active, it.id);
  audit(req, 'item', it.id, 'update', { ...f, active });
  return { ok: true };
}));

app.get('/api/items/:id/bom', auth, wrap((req) => {
  const it = getItem(req.user.org_id, req.params.id);
  return db.prepare(`SELECT b.component_id, b.qty, i.sku, i.name, i.uom FROM bom_lines b JOIN items i ON i.id=b.component_id
    WHERE b.org_id=? AND b.parent_id=? ORDER BY i.sku`).all(req.user.org_id, it.id);
}));

function explodeBom(orgId, rootItem, qty) {
  const byParent = new Map();
  for (const r of db.prepare(`SELECT b.parent_id, b.component_id, b.qty, i.sku, i.name, i.uom, i.type
    FROM bom_lines b JOIN items i ON i.id=b.component_id WHERE b.org_id=? ORDER BY i.sku`).all(orgId)) {
    if (!byParent.has(r.parent_id)) byParent.set(r.parent_id, []);
    byParent.get(r.parent_id).push(r);
  }
  const stockCache = new Map();
  const stockOf = (id) => {
    if (!stockCache.has(id)) {
      const available = availableOnHand(orgId, id);
      const held = Math.max(0, onHand(orgId, id) - available);
      stockCache.set(id, { available, held, left: available });
    }
    return stockCache.get(id);
  };
  const rollupMap = new Map();
  const addLeaf = (node, grossAdd, netAdd) => {
    if (!rollupMap.has(node.component_id)) {
      const st = stockOf(node.component_id);
      rollupMap.set(node.component_id, {
        component_id: node.component_id, sku: node.sku, name: node.name, uom: node.uom, type: node.type,
        gross_required: 0, net_required: 0, available: st.available, held: st.held, short: 0,
      });
    }
    const r = rollupMap.get(node.component_id);
    r.gross_required += grossAdd;
    r.net_required += netAdd;
  };
  let hasMultiLevel = false;
  const walk = (parentId, grossParentQty, netParentQty, depth, seen) => {
    if (depth >= 10) return [];
    const children = [];
    for (const l of byParent.get(parentId) || []) {
      if (seen.has(l.component_id)) continue;
      const grossQty = l.qty * grossParentQty;
      const st = stockOf(l.component_id);
      const subLines = byParent.get(l.component_id) || [];
      const hasBom = subLines.length > 0;
      if (depth > 0) hasMultiLevel = true;
      let netSub = l.qty * netParentQty;
      if (hasBom) {
        const useWip = Math.min(netSub, st.left);
        st.left -= useWip;
        netSub -= useWip;
      }
      const nextSeen = new Set(seen).add(l.component_id);
      const kids = hasBom ? walk(l.component_id, grossQty, netSub, depth + 1, nextSeen) : [];
      if (!hasBom) addLeaf(l, grossQty, l.qty * netParentQty);
      children.push({
        component_id: l.component_id, sku: l.sku, name: l.name, uom: l.uom, type: l.type,
        per_unit: l.qty, extended_qty: grossQty, available: st.available, held: st.held, has_bom: hasBom, children: kids,
      });
    }
    return children;
  };
  const tree = walk(rootItem.id, qty, qty, 0, new Set([rootItem.id]));
  const rollup = [...rollupMap.values()]
    .map((r) => ({ ...r, short: Math.max(0, r.net_required - r.available) }))
    .sort((a, b) => a.sku.localeCompare(b.sku));
  return { tree, rollup, has_multi_level: hasMultiLevel };
}

app.get('/api/items/:id/bom/explode', auth, wrap((req) => {
  const it = getItem(req.user.org_id, req.params.id);
  const qty = req.query.qty === undefined ? 1 : posNum(req.query.qty, 'Quantity');
  const exp = explodeBom(req.user.org_id, it, qty);
  return { item: { id: it.id, sku: it.sku, name: it.name, uom: it.uom, type: it.type }, qty, ...exp };
}));

function buildBomGraph(orgId, overrides) {
  const adj = new Map();
  for (const r of db.prepare('SELECT parent_id, component_id FROM bom_lines WHERE org_id=?').all(orgId)) {
    if (overrides && overrides.has(r.parent_id)) continue;
    if (!adj.has(r.parent_id)) adj.set(r.parent_id, []);
    adj.get(r.parent_id).push(r.component_id);
  }
  if (overrides) for (const [p, comps] of overrides) adj.set(p, [...comps]);
  return adj;
}
function bomReaches(adj, start, target, seen = new Set()) {
  if (start === target) return true;
  if (seen.has(start)) return false;
  seen.add(start);
  for (const next of adj.get(start) || []) if (bomReaches(adj, next, target, seen)) return true;
  return false;
}

app.put('/api/items/:id/bom', auth, role('planner'), wrap((req) => {
  const it = getItem(req.user.org_id, req.params.id);
  if (!it.active) throw bad('Item is inactive');
  const lines = Array.isArray(req.body.lines) ? req.body.lines : null;
  if (!lines) throw bad('lines array required');
  const seen = new Set();
  const clean = lines.map((l) => {
    const c = getItem(req.user.org_id, Number(l.component_id));
    if (!c.active) throw bad(`Component ${c.sku} is inactive`);
    if (c.id === it.id) throw bad('An item cannot be a component of itself');
    if (seen.has(c.id)) throw bad(`Duplicate component ${c.sku}`);
    seen.add(c.id);
    return { component_id: c.id, sku: c.sku, qty: posNum(l.qty, 'Component qty') };
  });
  const adj = buildBomGraph(req.user.org_id, new Map([[it.id, []]]));
  for (const l of clean) {
    if (bomReaches(adj, l.component_id, it.id)) throw bad(`Circular BOM reference involving ${l.sku}`);
  }
  db.transaction(() => {
    db.prepare('DELETE FROM bom_lines WHERE org_id=? AND parent_id=?').run(req.user.org_id, it.id);
    const ins = db.prepare('INSERT INTO bom_lines (org_id,parent_id,component_id,qty) VALUES (?,?,?,?)');
    clean.forEach((l) => ins.run(req.user.org_id, it.id, l.component_id, l.qty));
  })();
  audit(req, 'item', it.id, 'bom_update', clean.map(({ component_id, qty }) => ({ component_id, qty })));
  return { ok: true };
}));

// ----- stock -----
app.get('/api/stock/movements', auth, wrap((req) => {
  const params = [req.user.org_id]; let where = 'm.org_id=?';
  if (req.query.item_id) { where += ' AND m.item_id=?'; params.push(Number(req.query.item_id)); }
  if (req.query.type) { where += ' AND m.type=?'; params.push(req.query.type); }
  const q = likeParam(req.query.q);
  if (q) { where += " AND (i.sku LIKE ? ESCAPE '\\' OR COALESCE(m.lot,'') LIKE ? ESCAPE '\\' OR COALESCE(m.note,'') LIKE ? ESCAPE '\\')"; params.push(q, q, q); }
  const { limit, offset } = paginate(req, 200, 500);
  params.push(limit, offset);
  return db.prepare(`SELECT m.*, i.sku, i.name AS item_name, u.name AS user_name FROM stock_movements m
    JOIN items i ON i.id=m.item_id LEFT JOIN users u ON u.id=m.user_id
    WHERE ${where} ORDER BY m.id DESC LIMIT ? OFFSET ?`).all(...params);
}));

app.post('/api/stock/movements', auth, role('planner', 'operator'), wrap((req) => {
  const it = getItem(req.user.org_id, Number(req.body.item_id));
  if (!it.active) throw bad('Item is inactive');
  const type = req.body.type;
  if (!['receipt', 'issue', 'adjust'].includes(type)) throw bad('Type must be receipt, issue or adjust');
  let qty = Number(req.body.qty);
  if (!Number.isFinite(qty) || qty === 0) throw bad('Quantity must be a non-zero number');
  if (type !== 'adjust' && qty < 0) throw bad('Quantity must be positive');
  if (type === 'issue') qty = -qty;
  if (type === 'adjust' && !(req.body.note || '').toString().trim()) throw bad('A note is required for adjustments');
  const lot = str(req.body.lot, 'Lot', false), note = str(req.body.note, 'Note', false);
  const result = db.transaction(() => {
    const ins = db.prepare('INSERT INTO stock_movements (org_id,item_id,type,qty,lot,note,user_id) VALUES (?,?,?,?,?,?,?)');
    // positive: goes into the given lot. negative: taken from the given lot, or oldest lots first when blank.
    const slices = qty > 0 ? [{ lot, qty }] : allocate(req.user.org_id, it, -qty, lot).map((s) => ({ lot: s.lot, qty: -s.qty }));
    const ids = slices.map((s) => ins.run(req.user.org_id, it.id, type, s.qty, s.lot, note, req.user.id).lastInsertRowid);
    return { id: ids[0], slices, on_hand: onHand(req.user.org_id, it.id) };
  })();
  audit(req, 'stock', result.id, type, { item: it.sku, qty, lots: result.slices });
  return result;
}));

// ----- work orders -----
const nextSeq = (table, orgId) => (db.prepare(`SELECT COALESCE(MAX(seq),0)+1 AS n FROM ${table} WHERE org_id=?`).get(orgId).n);

const materialsFor = (orgId, wo) => {
  const lines = db.prepare(`SELECT b.component_id, b.qty AS per_unit, i.sku, i.name, i.uom FROM bom_lines b
    JOIN items i ON i.id=b.component_id WHERE b.org_id=? AND b.parent_id=?`).all(orgId, wo.item_id);
  return lines.map((l) => {
    const required = l.per_unit * wo.qty, avail = availableOnHand(orgId, l.component_id);
    const consumed = ['in_progress', 'completed'].includes(wo.status)
      ? db.prepare("SELECT COALESCE(SUM(-qty),0) AS q FROM stock_movements WHERE org_id=? AND wo_id=? AND item_id=? AND type='consume'").get(orgId, wo.id, l.component_id).q
      : null;
    const held = Math.max(0, onHand(orgId, l.component_id) - avail);
    const remReq = Math.max(0, required - (consumed || 0));
    const lots = ['completed', 'cancelled'].includes(wo.status) ? []
      : eligibleLots(orgId, l.component_id).eligible.map((r) => ({ lot: r.lot, balance: r.bal }));
    return { ...l, required, on_hand: avail, held, short: wo.status === 'completed' ? 0 : Math.max(0, remReq - avail), consumed, lots };
  });
};

app.get('/api/work-orders', auth, wrap((req) => {
  const params = [req.user.org_id]; let where = 'w.org_id=?';
  if (req.query.status) { where += ' AND w.status=?'; params.push(req.query.status); }
  const q = likeParam(req.query.q);
  if (q) { where += " AND (w.number LIKE ? ESCAPE '\\' OR i.sku LIKE ? ESCAPE '\\' OR i.name LIKE ? ESCAPE '\\' OR COALESCE(w.lot,'') LIKE ? ESCAPE '\\')"; params.push(q, q, q, q); }
  const { limit, offset } = paginate(req, 500, 500);
  params.push(limit, offset);
  return db.prepare(`SELECT w.*, i.sku, i.name AS item_name, i.uom FROM work_orders w JOIN items i ON i.id=w.item_id
    WHERE ${where} ORDER BY w.id DESC LIMIT ? OFFSET ?`).all(...params);
}));

app.post('/api/work-orders', auth, role('planner'), wrap((req) => {
  const it = getItem(req.user.org_id, Number(req.body.item_id));
  if (!it.active) throw bad('Item is inactive');
  if (it.type === 'raw') throw bad('Raw materials cannot be produced on a work order');
  const qty = posNum(req.body.qty, 'Quantity');
  const due = str(req.body.due_date, 'Due date', false);
  if (due && !/^\d{4}-\d{2}-\d{2}$/.test(due)) throw bad('Due date must be YYYY-MM-DD');
  const out = db.transaction(() => {
    const seq = nextSeq('work_orders', req.user.org_id);
    const number = 'WO-' + String(seq).padStart(5, '0');
    const id = db.prepare('INSERT INTO work_orders (org_id,seq,number,item_id,qty,due_date,notes,created_by) VALUES (?,?,?,?,?,?,?,?)')
      .run(req.user.org_id, seq, number, it.id, qty, due, str(req.body.notes, 'Notes', false), req.user.id).lastInsertRowid;
    return { id, number };
  })();
  audit(req, 'work_order', out.id, 'create', { number: out.number, item: it.sku, qty });
  return out;
}));

app.get('/api/work-orders/:id', auth, wrap((req) => {
  const wo = getWO(req.user.org_id, req.params.id);
  const item = db.prepare('SELECT sku,name,uom FROM items WHERE id=?').get(wo.item_id);
  const inspections = db.prepare(`SELECT * FROM inspections WHERE org_id=? AND wo_id=? ORDER BY id DESC`).all(req.user.org_id, wo.id);
  const ncrs = db.prepare(`SELECT id,number,title,severity,status FROM ncrs WHERE org_id=? AND wo_id=? ORDER BY id DESC`).all(req.user.org_id, wo.id);
  const history = db.prepare(`SELECT a.action, a.detail, a.created_at, u.name AS user_name FROM audit_log a LEFT JOIN users u ON u.id=a.user_id
    WHERE a.org_id=? AND a.entity='work_order' AND a.entity_id=? ORDER BY a.id`).all(req.user.org_id, wo.id);
  const lotRows = (type, sign) => db.prepare(`SELECT m.item_id, i.sku, m.lot, SUM(${sign}m.qty) AS qty FROM stock_movements m
    JOIN items i ON i.id=m.item_id WHERE m.org_id=? AND m.wo_id=? AND m.type=? GROUP BY m.item_id, m.lot ORDER BY i.sku`)
    .all(req.user.org_id, wo.id, type);
  const remQty = ['completed', 'cancelled'].includes(wo.status) ? wo.qty : Math.max(0, wo.qty - wo.produced_qty - wo.scrap_qty);
  const exp = remQty > 0 ? explodeBom(req.user.org_id, { id: wo.item_id }, remQty) : { has_multi_level: false, rollup: [] };
  return { ...wo, item, materials: materialsFor(req.user.org_id, wo),
    bom_rollup: exp.has_multi_level ? exp.rollup : [],
    inspections, ncrs, history,
    lots_consumed: lotRows('consume', '-'), lots_produced: lotRows('produce', '') };
}));

const transition = (name, from, to, extra) => wrap((req) => {
  const wo = getWO(req.user.org_id, req.params.id);
  if (!from.includes(wo.status)) throw bad(`Cannot ${name} a work order that is ${wo.status}`);
  const detail = extra ? extra(req, wo) : null;
  if (to) db.prepare('UPDATE work_orders SET status=? WHERE id=?').run(to, wo.id);
  audit(req, 'work_order', wo.id, name, detail);
  return { ok: true, status: to || wo.status };
});

app.put('/api/work-orders/:id', auth, role('planner'), wrap((req) => {
  const wo = getWO(req.user.org_id, req.params.id);
  if (!['planned', 'released'].includes(wo.status)) throw bad(`Cannot edit a work order that is ${wo.status}`);
  const qty = req.body.qty === undefined ? wo.qty : posNum(req.body.qty, 'Quantity');
  const due = req.body.due_date === undefined ? wo.due_date : str(req.body.due_date, 'Due date', false);
  if (due && !/^\d{4}-\d{2}-\d{2}$/.test(due)) throw bad('Due date must be YYYY-MM-DD');
  const notes = req.body.notes === undefined ? wo.notes : str(req.body.notes, 'Notes', false);
  db.prepare('UPDATE work_orders SET qty=?, due_date=?, notes=? WHERE id=?').run(qty, due, notes, wo.id);
  audit(req, 'work_order', wo.id, 'update', { qty, due_date: due, notes });
  return { ok: true };
}));

app.post('/api/work-orders/:id/release', auth, role('planner'), transition('release', ['planned'], 'released'));
app.post('/api/work-orders/:id/cancel', auth, role('planner'), transition('cancel', ['planned', 'released', 'in_progress'], 'cancelled'));
app.post('/api/work-orders/:id/start', auth, role('planner', 'operator'), wrap((req) => {
  const wo = getWO(req.user.org_id, req.params.id);
  if (wo.status !== 'released') throw bad(`Cannot start a work order that is ${wo.status}`);
  db.prepare("UPDATE work_orders SET status='in_progress', started_at=CURRENT_TIMESTAMP WHERE id=?").run(wo.id);
  audit(req, 'work_order', wo.id, 'start');
  return { ok: true, status: 'in_progress' };
}));

function pickSlices(orgId, comp, need, pick) {
  if (pick == null || pick === '') return allocate(orgId, comp, need, null);
  if (typeof pick === 'string') return allocate(orgId, comp, need, pick, true);
  if (!Array.isArray(pick) || !pick.length) throw bad(`Invalid lot_picks for ${comp.sku}`);
  const seen = new Set(), slices = [];
  let sum = 0;
  for (const p of pick) {
    const lot = str(p.lot, 'Lot', false);
    if (seen.has(lot)) throw bad(`Duplicate lot in lot_picks for ${comp.sku}`);
    seen.add(lot);
    const q = posNum(p.qty, 'Picked qty');
    sum += q;
    slices.push(...allocate(orgId, comp, q, lot, true));
  }
  if (Math.abs(sum - need) > EPS) throw bad(`Picked lot quantities for ${comp.sku} must sum to ${need} (got ${sum})`);
  return slices;
}

const handleWorkOrderProduction = (close) => wrap((req) => {
  const produced = Number(req.body.produced_qty ?? 0), scrap = Number(req.body.scrap_qty ?? 0);
  if (!Number.isFinite(produced) || produced < 0) throw bad('Produced quantity must be 0 or more');
  if (!Number.isFinite(scrap) || scrap < 0) throw bad('Scrap quantity must be 0 or more');
  const lot = str(req.body.lot, 'Lot', false);
  const picks = req.body.lot_picks && typeof req.body.lot_picks === 'object' ? req.body.lot_picks : {};
  const out = db.transaction(() => {
    const wo = getWO(req.user.org_id, req.params.id);
    if (wo.status !== 'in_progress') throw bad(`Cannot ${close ? 'complete' : 'record production for'} a work order that is ${wo.status}`);
    const hasPrior = (wo.produced_qty + wo.scrap_qty) > EPS;
    if (produced + scrap <= 0 && (!close || !hasPrior)) throw bad('Enter produced or scrap quantity');
    const bom = db.prepare('SELECT b.component_id, b.qty, i.sku FROM bom_lines b JOIN items i ON i.id=b.component_id WHERE b.org_id=? AND b.parent_id=?')
      .all(req.user.org_id, wo.item_id);
    const mv = db.prepare('INSERT INTO stock_movements (org_id,item_id,type,qty,lot,note,wo_id,user_id) VALUES (?,?,?,?,?,?,?,?)');
    const consumed = [];
    if (produced + scrap > 0) {
      for (const l of bom) {
        const need = l.qty * (produced + scrap);
        for (const s of pickSlices(req.user.org_id, { id: l.component_id, sku: l.sku }, need, picks[l.component_id])) {
          mv.run(req.user.org_id, l.component_id, 'consume', -s.qty, s.lot, `Consumed by ${wo.number}`, wo.id, req.user.id);
          consumed.push({ sku: l.sku, lot: s.lot, qty: s.qty });
        }
      }
    }
    const outLot = (produced > 0 ? (lot || wo.number) : wo.lot) || (close ? (lot || wo.number) : null);
    if (produced > 0) mv.run(req.user.org_id, wo.item_id, 'produce', produced, outLot, `Produced by ${wo.number}`, wo.id, req.user.id);
    const totProduced = wo.produced_qty + produced, totScrap = wo.scrap_qty + scrap;
    if (close) {
      db.prepare("UPDATE work_orders SET status='completed', produced_qty=?, scrap_qty=?, lot=?, completed_at=CURRENT_TIMESTAMP WHERE id=?")
        .run(totProduced, totScrap, outLot, wo.id);
    } else {
      db.prepare('UPDATE work_orders SET produced_qty=?, scrap_qty=?, lot=COALESCE(?, lot) WHERE id=?')
        .run(totProduced, totScrap, outLot, wo.id);
    }
    return { wo, consumed, outLot, totProduced, totScrap };
  })();
  audit(req, 'work_order', out.wo.id, close ? 'complete' : 'produce', { produced, scrap, lot: out.outLot, consumed: out.consumed });
  return { ok: true, status: close ? 'completed' : 'in_progress', lot: out.outLot, produced_qty: out.totProduced, scrap_qty: out.totScrap, consumed: out.consumed };
});

app.post('/api/work-orders/:id/produce', auth, role('planner', 'operator'), handleWorkOrderProduction(false));
app.post('/api/work-orders/:id/complete', auth, role('planner', 'operator'), handleWorkOrderProduction(true));

// ----- quality: inspections -----
app.get('/api/inspections', auth, wrap((req) => {
  const params = [req.user.org_id]; let where = 'n.org_id=?';
  if (req.query.result) { where += ' AND n.result=?'; params.push(req.query.result); }
  const q = likeParam(req.query.q);
  if (q) { where += " AND (COALESCE(i.sku,'') LIKE ? ESCAPE '\\' OR COALESCE(w.number,'') LIKE ? ESCAPE '\\' OR COALESCE(n.lot,'') LIKE ? ESCAPE '\\' OR COALESCE(n.notes,'') LIKE ? ESCAPE '\\')"; params.push(q, q, q, q); }
  const { limit, offset } = paginate(req, 300, 500);
  params.push(limit, offset);
  return db.prepare(`SELECT n.*, i.sku, w.number AS wo_number, u.name AS inspector FROM inspections n
    LEFT JOIN items i ON i.id=n.item_id LEFT JOIN work_orders w ON w.id=n.wo_id LEFT JOIN users u ON u.id=n.inspector_id
    WHERE ${where} ORDER BY n.id DESC LIMIT ? OFFSET ?`).all(...params);
}));

app.post('/api/inspections', auth, role('quality', 'operator'), wrap((req) => {
  const type = req.body.type; if (!['incoming', 'in_process', 'final'].includes(type)) throw bad('Invalid inspection type');
  const result = req.body.result; if (!['pass', 'fail'].includes(result)) throw bad('Result must be pass or fail');
  let itemId = optItem(req.user.org_id, req.body.item_id); const woId = optWO(req.user.org_id, req.body.wo_id);
  if (!itemId && woId) itemId = getWO(req.user.org_id, woId).item_id;
  if (itemId && woId && getWO(req.user.org_id, woId).item_id !== itemId) throw bad('Inspection item must match the work order product');
  const lot = str(req.body.lot, 'Lot', false);
  if (!itemId && !woId) throw bad('Select an item or a work order');
  const out = db.transaction(() => {
    const id = db.prepare('INSERT INTO inspections (org_id,type,item_id,wo_id,lot,result,measurements,notes,inspector_id) VALUES (?,?,?,?,?,?,?,?,?)')
      .run(req.user.org_id, type, itemId, woId, lot, result,
        str(req.body.measurements, 'Measurements', false), str(req.body.notes, 'Notes', false), req.user.id).lastInsertRowid;
    if (result === 'fail' && itemId && lot) {
      db.prepare(`INSERT INTO lot_quality (org_id,item_id,lot,status,hold_reason,updated_by,updated_at) VALUES (?,?,?,'on_hold',?,?,CURRENT_TIMESTAMP)
        ON CONFLICT(org_id,item_id,lot) DO UPDATE SET status='on_hold',hold_reason=excluded.hold_reason,updated_by=excluded.updated_by,updated_at=CURRENT_TIMESTAMP`)
        .run(req.user.org_id, itemId, lot, str(req.body.notes, 'Notes', false) || 'Failed inspection', req.user.id);
    }
    let ncr = null;
    if (result === 'fail' && req.body.create_ncr) {
      const seq = nextSeq('ncrs', req.user.org_id), number = 'NCR-' + String(seq).padStart(5, '0');
      const nid = db.prepare('INSERT INTO ncrs (org_id,seq,number,title,description,severity,item_id,wo_id,inspection_id,created_by) VALUES (?,?,?,?,?,?,?,?,?,?)')
        .run(req.user.org_id, seq, number, `Failed ${type.replace('_', '-')} inspection`, str(req.body.notes, 'Notes', false),
          'minor', itemId, woId, id, req.user.id).lastInsertRowid;
      ncr = { id: nid, number };
    }
    return { id, ncr };
  })();
  audit(req, 'inspection', out.id, result, { type, ncr: out.ncr && out.ncr.number });
  return out;
}));

// ----- quality: NCRs -----
app.get('/api/ncrs', auth, wrap((req) => {
  const params = [req.user.org_id]; let where = 'n.org_id=?';
  if (req.query.status) { where += ' AND n.status=?'; params.push(req.query.status); }
  const q = likeParam(req.query.q);
  if (q) { where += " AND (n.number LIKE ? ESCAPE '\\' OR n.title LIKE ? ESCAPE '\\' OR COALESCE(i.sku,'') LIKE ? ESCAPE '\\' OR COALESCE(w.number,'') LIKE ? ESCAPE '\\')"; params.push(q, q, q, q); }
  const { limit, offset } = paginate(req, 300, 500);
  params.push(limit, offset);
  return db.prepare(`SELECT n.*, i.sku, w.number AS wo_number FROM ncrs n LEFT JOIN items i ON i.id=n.item_id
    LEFT JOIN work_orders w ON w.id=n.wo_id WHERE ${where} ORDER BY n.status='open' DESC, n.id DESC LIMIT ? OFFSET ?`).all(...params);
}));

app.post('/api/ncrs', auth, wrap((req) => {
  const sev = req.body.severity || 'minor'; if (!['minor', 'major', 'critical'].includes(sev)) throw bad('Invalid severity');
  const title = str(req.body.title, 'Title');
  const itemId = optItem(req.user.org_id, req.body.item_id), woId = optWO(req.user.org_id, req.body.wo_id);
  const out = db.transaction(() => {
    const seq = nextSeq('ncrs', req.user.org_id), number = 'NCR-' + String(seq).padStart(5, '0');
    const id = db.prepare('INSERT INTO ncrs (org_id,seq,number,title,description,severity,item_id,wo_id,created_by) VALUES (?,?,?,?,?,?,?,?,?)')
      .run(req.user.org_id, seq, number, title, str(req.body.description, 'Description', false), sev, itemId, woId, req.user.id).lastInsertRowid;
    return { id, number };
  })();
  audit(req, 'ncr', out.id, 'create', { number: out.number, severity: sev });
  return out;
}));

app.post('/api/ncrs/:id/close', auth, role('quality'), wrap((req) => {
  const n = db.prepare('SELECT * FROM ncrs WHERE id=? AND org_id=?').get(req.params.id, req.user.org_id);
  if (!n) throw new HttpError(404, 'NCR not found');
  if (n.status === 'closed') throw bad('NCR already closed');
  const ca = str(req.body.corrective_action, 'Corrective action');
  db.prepare("UPDATE ncrs SET status='closed', corrective_action=?, closed_by=?, closed_at=CURRENT_TIMESTAMP WHERE id=?").run(ca, req.user.id, n.id);
  audit(req, 'ncr', n.id, 'close', { corrective_action: ca });
  return { ok: true };
}));

app.post('/api/lots/:itemId/:lot/release', auth, role('quality'), wrap((req) => {
  const item = getItem(req.user.org_id, Number(req.params.itemId));
  const lot = req.params.lot; // Express has already URL-decoded this; decoding again breaks lots containing '%'
  const q = db.prepare('SELECT * FROM lot_quality WHERE org_id=? AND item_id=? AND lot=?').get(req.user.org_id, item.id, lot);
  if (!q || q.status !== 'on_hold') throw bad('Lot is not on quality hold');
  const latest = db.prepare('SELECT * FROM inspections WHERE org_id=? AND item_id=? AND lot=? ORDER BY id DESC LIMIT 1').get(req.user.org_id, item.id, lot);
  if (!latest || latest.result !== 'pass') throw bad('A passing re-inspection is required before release');
  const openNcr = db.prepare("SELECT id FROM ncrs WHERE org_id=? AND item_id=? AND status='open' AND (inspection_id IN (SELECT id FROM inspections WHERE org_id=? AND item_id=? AND lot=?)) LIMIT 1")
    .get(req.user.org_id, item.id, req.user.org_id, item.id, lot);
  if (openNcr) throw bad('Close the associated NCR before releasing this lot');
  db.prepare("UPDATE lot_quality SET status='released',hold_reason=NULL,updated_by=?,updated_at=CURRENT_TIMESTAMP WHERE id=?").run(req.user.id, q.id);
  audit(req, 'lot', q.id, 'quality_release', { item: item.sku, lot });
  return { ok: true, status: 'released' };
}));

// Reject a held lot. With scrap=true its remaining stock is written off (an 'adjust' movement), so bad stock can leave the books.
app.post('/api/lots/:itemId/:lot/reject', auth, role('quality'), wrap((req) => {
  const item = getItem(req.user.org_id, Number(req.params.itemId));
  const lot = req.params.lot;
  const reason = str(req.body.reason, 'Reason');
  const scrap = !!req.body.scrap;
  const out = db.transaction(() => {
    const q = db.prepare('SELECT * FROM lot_quality WHERE org_id=? AND item_id=? AND lot=?').get(req.user.org_id, item.id, lot);
    if (!q || q.status !== 'on_hold') throw bad('Only a lot on quality hold can be rejected');
    let scrapped = 0;
    if (scrap) {
      scrapped = db.prepare('SELECT COALESCE(SUM(qty),0) AS q FROM stock_movements WHERE org_id=? AND item_id=? AND lot IS ?').get(req.user.org_id, item.id, lot).q;
      if (scrapped > 0) db.prepare('INSERT INTO stock_movements (org_id,item_id,type,qty,lot,note,user_id) VALUES (?,?,?,?,?,?,?)')
        .run(req.user.org_id, item.id, 'adjust', -scrapped, lot, `Scrapped (rejected lot): ${reason}`, req.user.id);
    }
    db.prepare("UPDATE lot_quality SET status='rejected',hold_reason=?,updated_by=?,updated_at=CURRENT_TIMESTAMP WHERE id=?").run(reason, req.user.id, q.id);
    return { id: q.id, scrapped };
  })();
  audit(req, 'lot', out.id, 'quality_reject', { item: item.sku, lot, reason, scrapped: out.scrapped });
  return { ok: true, status: 'rejected', scrapped: out.scrapped };
}));

// ----- lots & traceability -----
const lotKey = (l) => (l == null || l === '' ? null : String(l));

app.get('/api/lots', auth, wrap((req) => {
  const params = [req.user.org_id]; let where = 'm.org_id=? AND m.lot IS NOT NULL';
  if (req.query.item_id) { where += ' AND m.item_id=?'; params.push(Number(req.query.item_id)); }
  if (req.query.status) { where += " AND COALESCE(q.status,'pending_inspection')=?"; params.push(req.query.status); }
  const q = likeParam(req.query.q);
  if (q) { where += " AND (i.sku LIKE ? ESCAPE '\\' OR i.name LIKE ? ESCAPE '\\' OR m.lot LIKE ? ESCAPE '\\')"; params.push(q, q, q); }
  const { limit, offset } = paginate(req, 500, 500);
  params.push(limit, offset);
  return db.prepare(`SELECT m.item_id, i.sku, i.name, i.uom, m.lot, SUM(m.qty) AS balance, MIN(m.created_at) AS first_seen,
    COALESCE(q.status,'pending_inspection') AS quality_status, q.hold_reason
    FROM stock_movements m JOIN items i ON i.id=m.item_id LEFT JOIN lot_quality q ON q.org_id=m.org_id AND q.item_id=m.item_id AND q.lot=m.lot
    WHERE ${where} GROUP BY m.item_id, m.lot ORDER BY MAX(m.id) DESC LIMIT ? OFFSET ?`).all(...params);
}));

const itemInfo = (o, id) => db.prepare('SELECT id, sku, name, uom FROM items WHERE id=? AND org_id=?').get(id, o);
const woInfo = (o, id) => db.prepare('SELECT id, number, status, completed_at, produced_qty, scrap_qty FROM work_orders WHERE id=? AND org_id=?').get(id, o);

// what we know about one (item, lot): stock left, receipts, what was issued out, quality records
function lotFacts(o, itemId, lot) {
  const base = 'FROM stock_movements WHERE org_id=? AND item_id=? AND lot IS ?';
  const balance = db.prepare(`SELECT COALESCE(SUM(qty),0) AS v ${base}`).get(o, itemId, lot).v;
  const receipts = db.prepare(`SELECT m.created_at, m.qty, m.note, p.number AS po_number, s.name AS supplier_name
    FROM stock_movements m LEFT JOIN purchase_orders p ON p.id=m.po_id LEFT JOIN suppliers s ON s.id=p.supplier_id
    WHERE m.org_id=? AND m.item_id=? AND m.lot IS ? AND m.type='receipt' ORDER BY m.id`).all(o, itemId, lot);
  const issues = db.prepare(`SELECT m.created_at, -m.qty AS qty, m.note, sh.number AS shipment_number, c.name AS customer_name
    FROM stock_movements m LEFT JOIN shipments sh ON sh.id=m.shipment_id LEFT JOIN customers c ON c.id=sh.customer_id
    WHERE m.org_id=? AND m.item_id=? AND m.lot IS ? AND m.type='issue' ORDER BY m.id`).all(o, itemId, lot);
  const inspections = db.prepare('SELECT type, result, notes, created_at FROM inspections WHERE org_id=? AND item_id=? AND lot IS ? ORDER BY id').all(o, itemId, lot);
  return { balance, receipts, issues, issued_total: issues.reduce((s, r) => s + r.qty, 0), inspections };
}

const MAX_DEPTH = 6;

// forward: where did this lot go? (work orders that consumed it -> lots they produced -> ...)
function forwardOf(o, itemId, lot, depth, path) {
  const key = itemId + '|' + lot;
  const node = { item: itemInfo(o, itemId), lot, ...lotFacts(o, itemId, lot), used_in: [] };
  if (depth >= MAX_DEPTH || path.has(key)) return node;
  const next = new Set(path).add(key);
  const uses = db.prepare(`SELECT wo_id, SUM(-qty) AS qty FROM stock_movements WHERE org_id=? AND item_id=? AND lot IS ?
    AND type='consume' AND wo_id IS NOT NULL GROUP BY wo_id ORDER BY wo_id`).all(o, itemId, lot);
  for (const u of uses) {
    const outs = db.prepare(`SELECT item_id, lot, SUM(qty) AS qty FROM stock_movements WHERE org_id=? AND wo_id=? AND type='produce'
      GROUP BY item_id, lot`).all(o, u.wo_id);
    node.used_in.push({ wo: woInfo(o, u.wo_id), qty: u.qty,
      outputs: outs.map((out) => ({ qty: out.qty, ...forwardOf(o, out.item_id, out.lot, depth + 1, next) })) });
  }
  return node;
}

// backward: where did this lot come from? (work order that made it -> lots it consumed -> ...)
function backwardOf(o, itemId, lot, depth, path) {
  const key = itemId + '|' + lot;
  const node = { item: itemInfo(o, itemId), lot, ...lotFacts(o, itemId, lot), produced_by: [] };
  if (depth >= MAX_DEPTH || path.has(key)) return node;
  const next = new Set(path).add(key);
  const made = db.prepare(`SELECT wo_id, SUM(qty) AS qty FROM stock_movements WHERE org_id=? AND item_id=? AND lot IS ?
    AND type='produce' AND wo_id IS NOT NULL GROUP BY wo_id ORDER BY wo_id`).all(o, itemId, lot);
  for (const m of made) {
    const ins = db.prepare(`SELECT item_id, lot, SUM(-qty) AS qty FROM stock_movements WHERE org_id=? AND wo_id=? AND type='consume'
      GROUP BY item_id, lot ORDER BY item_id`).all(o, m.wo_id);
    const inspections = db.prepare('SELECT type, result, notes, created_at FROM inspections WHERE org_id=? AND wo_id=? ORDER BY id').all(o, m.wo_id);
    node.produced_by.push({ wo: woInfo(o, m.wo_id), qty: m.qty, inspections,
      inputs: ins.map((i) => ({ qty: i.qty, ...backwardOf(o, i.item_id, i.lot, depth + 1, next) })) });
  }
  return node;
}

app.get('/api/trace', auth, wrap((req) => {
  if (!req.query.item_id) throw bad('item_id is required');
  const o = req.user.org_id, it = getItem(o, Number(req.query.item_id)), lot = lotKey(req.query.lot);
  if (!db.prepare('SELECT 1 FROM stock_movements WHERE org_id=? AND item_id=? AND lot IS ? LIMIT 1').get(o, it.id, lot))
    throw new HttpError(404, 'No stock movements found for that item and lot');
  return { forward: forwardOf(o, it.id, lot, 0, new Set()), backward: backwardOf(o, it.id, lot, 0, new Set()) };
}));

// ----- suppliers & purchase orders -----
const getSupplier = (orgId, id) => {
  const s = db.prepare('SELECT * FROM suppliers WHERE id=? AND org_id=?').get(id, orgId);
  if (!s) throw new HttpError(404, 'Supplier not found');
  return s;
};
const getPO = (orgId, id) => {
  const po = db.prepare('SELECT * FROM purchase_orders WHERE id=? AND org_id=?').get(id, orgId);
  if (!po) throw new HttpError(404, 'Purchase order not found');
  return po;
};

app.get('/api/suppliers', auth, wrap((req) => {
  const params = [req.user.org_id]; let where = 'org_id=?';
  const q = likeParam(req.query.q);
  if (q) { where += " AND (name LIKE ? ESCAPE '\\' OR COALESCE(code,'') LIKE ? ESCAPE '\\')"; params.push(q, q); }
  const { limit, offset } = paginate(req, 200, 500);
  params.push(limit, offset);
  return db.prepare(`SELECT * FROM suppliers WHERE ${where} ORDER BY name LIMIT ? OFFSET ?`).all(...params);
}));

app.post('/api/suppliers', auth, role('planner'), wrap((req) => {
  const name = str(req.body.name, 'Supplier name');
  if (db.prepare('SELECT 1 FROM suppliers WHERE org_id=? AND name=?').get(req.user.org_id, name)) throw bad('Supplier already exists');
  const code = str(req.body.code, 'Code', false), email = str(req.body.email, 'Email', false);
  const phone = str(req.body.phone, 'Phone', false), notes = str(req.body.notes, 'Notes', false);
  const id = db.prepare('INSERT INTO suppliers (org_id,name,code,email,phone,notes) VALUES (?,?,?,?,?,?)')
    .run(req.user.org_id, name, code, email, phone, notes).lastInsertRowid;
  audit(req, 'supplier', id, 'create', { name, code });
  return { id };
}));

app.put('/api/suppliers/:id', auth, role('planner'), wrap((req) => {
  const s = getSupplier(req.user.org_id, Number(req.params.id));
  const name = req.body.name === undefined ? s.name : str(req.body.name, 'Supplier name');
  if (db.prepare('SELECT 1 FROM suppliers WHERE org_id=? AND name=? AND id<>?').get(req.user.org_id, name, s.id)) throw bad('Supplier already exists');
  const active = req.body.active === undefined ? s.active : (req.body.active ? 1 : 0);
  const code = req.body.code === undefined ? s.code : str(req.body.code, 'Code', false);
  const email = req.body.email === undefined ? s.email : str(req.body.email, 'Email', false);
  const phone = req.body.phone === undefined ? s.phone : str(req.body.phone, 'Phone', false);
  const notes = req.body.notes === undefined ? s.notes : str(req.body.notes, 'Notes', false);
  db.prepare('UPDATE suppliers SET name=?,code=?,email=?,phone=?,notes=?,active=? WHERE id=?')
    .run(name, code, email, phone, notes, active, s.id);
  audit(req, 'supplier', s.id, 'update', { name, active });
  return { ok: true };
}));

function cleanPoLines(orgId, rawLines) {
  const lines = Array.isArray(rawLines) ? rawLines : null;
  if (!lines || !lines.length) throw bad('At least one PO line is required');
  const seen = new Set();
  return lines.map((l) => {
    const it = getItem(orgId, Number(l.item_id));
    if (!it.active) throw bad(`Item ${it.sku} is inactive`);
    if (seen.has(it.id)) throw bad(`Duplicate item ${it.sku} on PO`);
    seen.add(it.id);
    const unit_cost = Number(l.unit_cost ?? 0);
    if (!Number.isFinite(unit_cost) || unit_cost < 0) throw bad('Unit cost must be 0 or more');
    return { item_id: it.id, sku: it.sku, qty: posNum(l.qty, 'Quantity'), unit_cost };
  });
}

app.get('/api/purchase-orders', auth, wrap((req) => {
  const params = [req.user.org_id]; let where = 'p.org_id=?';
  if (req.query.status) { where += ' AND p.status=?'; params.push(req.query.status); }
  const q = likeParam(req.query.q);
  if (q) { where += " AND (p.number LIKE ? ESCAPE '\\' OR s.name LIKE ? ESCAPE '\\')"; params.push(q, q); }
  const { limit, offset } = paginate(req, 200, 500);
  params.push(limit, offset);
  return db.prepare(`SELECT p.*, s.name AS supplier_name,
    (SELECT COUNT(*) FROM po_lines l WHERE l.po_id=p.id) AS line_count,
    (SELECT COALESCE(SUM(l.qty * l.unit_cost),0) FROM po_lines l WHERE l.po_id=p.id) AS total_cost
    FROM purchase_orders p JOIN suppliers s ON s.id=p.supplier_id
    WHERE ${where} ORDER BY p.id DESC LIMIT ? OFFSET ?`).all(...params);
}));

app.post('/api/purchase-orders', auth, role('planner'), wrap((req) => {
  const sup = getSupplier(req.user.org_id, Number(req.body.supplier_id));
  if (!sup.active) throw bad('Supplier is inactive');
  const exp = str(req.body.expected_date, 'Expected date', false);
  if (exp && !/^\d{4}-\d{2}-\d{2}$/.test(exp)) throw bad('Expected date must be YYYY-MM-DD');
  const clean = cleanPoLines(req.user.org_id, req.body.lines);
  const out = db.transaction(() => {
    const seq = nextSeq('purchase_orders', req.user.org_id);
    const number = 'PO-' + String(seq).padStart(5, '0');
    const id = db.prepare('INSERT INTO purchase_orders (org_id,seq,number,supplier_id,expected_date,notes,created_by) VALUES (?,?,?,?,?,?,?)')
      .run(req.user.org_id, seq, number, sup.id, exp, str(req.body.notes, 'Notes', false), req.user.id).lastInsertRowid;
    const ins = db.prepare('INSERT INTO po_lines (org_id,po_id,item_id,qty,unit_cost) VALUES (?,?,?,?,?)');
    for (const l of clean) ins.run(req.user.org_id, id, l.item_id, l.qty, l.unit_cost);
    return { id, number };
  })();
  audit(req, 'purchase_order', out.id, 'create', { number: out.number, supplier: sup.name, lines: clean.length });
  return out;
}));

app.get('/api/purchase-orders/:id', auth, wrap((req) => {
  const po = getPO(req.user.org_id, Number(req.params.id));
  const supplier = getSupplier(req.user.org_id, po.supplier_id);
  const lines = db.prepare(`SELECT l.*, i.sku, i.name, i.uom FROM po_lines l JOIN items i ON i.id=l.item_id
    WHERE l.org_id=? AND l.po_id=? ORDER BY i.sku`).all(req.user.org_id, po.id);
  const receipts = db.prepare(`SELECT m.*, i.sku, u.name AS user_name FROM stock_movements m
    JOIN items i ON i.id=m.item_id LEFT JOIN users u ON u.id=m.user_id
    WHERE m.org_id=? AND m.po_id=? ORDER BY m.id DESC`).all(req.user.org_id, po.id);
  return { ...po, supplier, lines, receipts };
}));

app.put('/api/purchase-orders/:id', auth, role('planner'), wrap((req) => {
  const po = getPO(req.user.org_id, Number(req.params.id));
  if (po.status !== 'draft') throw bad(`Cannot edit a purchase order that is ${po.status}`);
  const exp = req.body.expected_date === undefined ? po.expected_date : str(req.body.expected_date, 'Expected date', false);
  if (exp && !/^\d{4}-\d{2}-\d{2}$/.test(exp)) throw bad('Expected date must be YYYY-MM-DD');
  const notes = req.body.notes === undefined ? po.notes : str(req.body.notes, 'Notes', false);
  const clean = req.body.lines !== undefined ? cleanPoLines(req.user.org_id, req.body.lines) : null;
  db.transaction(() => {
    db.prepare('UPDATE purchase_orders SET expected_date=?, notes=? WHERE id=?').run(exp, notes, po.id);
    if (clean) {
      db.prepare('DELETE FROM po_lines WHERE org_id=? AND po_id=?').run(req.user.org_id, po.id);
      const ins = db.prepare('INSERT INTO po_lines (org_id,po_id,item_id,qty,unit_cost) VALUES (?,?,?,?,?)');
      for (const l of clean) ins.run(req.user.org_id, po.id, l.item_id, l.qty, l.unit_cost);
    }
  })();
  audit(req, 'purchase_order', po.id, 'update', { expected_date: exp });
  return { ok: true };
}));

app.post('/api/purchase-orders/:id/order', auth, role('planner'), wrap((req) => {
  const po = getPO(req.user.org_id, Number(req.params.id));
  if (po.status !== 'draft') throw bad(`Cannot place order that is ${po.status}`);
  db.prepare("UPDATE purchase_orders SET status='ordered', ordered_at=CURRENT_TIMESTAMP WHERE id=?").run(po.id);
  audit(req, 'purchase_order', po.id, 'order');
  return { ok: true, status: 'ordered' };
}));

app.post('/api/purchase-orders/:id/cancel', auth, role('planner'), wrap((req) => {
  const po = getPO(req.user.org_id, Number(req.params.id));
  if (!['draft', 'ordered'].includes(po.status)) throw bad(`Cannot cancel a purchase order that is ${po.status}`);
  db.prepare("UPDATE purchase_orders SET status='cancelled' WHERE id=?").run(po.id);
  audit(req, 'purchase_order', po.id, 'cancel');
  return { ok: true, status: 'cancelled' };
}));

app.post('/api/purchase-orders/:id/receive', auth, role('planner', 'operator'), wrap((req) => {
  const linesIn = Array.isArray(req.body.lines) ? req.body.lines : null;
  if (!linesIn || !linesIn.length) throw bad('lines array required');
  const out = db.transaction(() => {
    const po = getPO(req.user.org_id, Number(req.params.id));
    if (!['ordered', 'partial'].includes(po.status)) throw bad(`Cannot receive a purchase order that is ${po.status}`);
    const dbLines = new Map(db.prepare('SELECT l.*, i.sku FROM po_lines l JOIN items i ON i.id=l.item_id WHERE l.org_id=? AND l.po_id=?')
      .all(req.user.org_id, po.id).map((l) => [l.id, l]));
    const mv = db.prepare("INSERT INTO stock_movements (org_id,item_id,type,qty,lot,note,po_id,user_id) VALUES (?,?,'receipt',?,?,?,?,?)");
    const upd = db.prepare('UPDATE po_lines SET received_qty=? WHERE id=?');
    const received = [];
    for (const r of linesIn) {
      const l = dbLines.get(Number(r.line_id));
      if (!l) throw bad('PO line not found');
      const qty = posNum(r.qty, 'Quantity');
      if (l.received_qty + qty > l.qty + EPS) throw bad(`Cannot receive ${qty} of ${l.sku}: only ${l.qty - l.received_qty} remaining`);
      const lot = str(r.lot, 'Lot', false);
      const note = str(r.note, 'Note', false) || `Received from ${po.number}`;
      mv.run(req.user.org_id, l.item_id, qty, lot, note, po.id, req.user.id);
      l.received_qty += qty;
      upd.run(l.received_qty, l.id);
      received.push({ sku: l.sku, qty, lot });
    }
    const done = [...dbLines.values()].every((l) => l.received_qty >= l.qty - EPS);
    const status = done ? 'received' : 'partial';
    db.prepare(`UPDATE purchase_orders SET status=?${done ? ', received_at=CURRENT_TIMESTAMP' : ''} WHERE id=?`).run(status, po.id);
    return { po, status, received };
  })();
  audit(req, 'purchase_order', out.po.id, 'receive', { status: out.status, received: out.received });
  return { ok: true, status: out.status, received: out.received };
}));

// ----- customers & shipments -----
const getCustomer = (orgId, id) => {
  const c = db.prepare('SELECT * FROM customers WHERE id=? AND org_id=?').get(id, orgId);
  if (!c) throw new HttpError(404, 'Customer not found');
  return c;
};
const getShipment = (orgId, id) => {
  const sh = db.prepare('SELECT * FROM shipments WHERE id=? AND org_id=?').get(id, orgId);
  if (!sh) throw new HttpError(404, 'Shipment not found');
  return sh;
};

app.get('/api/customers', auth, wrap((req) => {
  const params = [req.user.org_id]; let where = 'org_id=?';
  const q = likeParam(req.query.q);
  if (q) { where += " AND (name LIKE ? ESCAPE '\\' OR COALESCE(code,'') LIKE ? ESCAPE '\\')"; params.push(q, q); }
  const { limit, offset } = paginate(req, 200, 500);
  params.push(limit, offset);
  return db.prepare(`SELECT * FROM customers WHERE ${where} ORDER BY name LIMIT ? OFFSET ?`).all(...params);
}));

app.post('/api/customers', auth, role('planner'), wrap((req) => {
  const name = str(req.body.name, 'Customer name');
  if (db.prepare('SELECT 1 FROM customers WHERE org_id=? AND name=?').get(req.user.org_id, name)) throw bad('Customer already exists');
  const id = db.prepare('INSERT INTO customers (org_id,name,code,email,phone,address,gstin,notes) VALUES (?,?,?,?,?,?,?,?)')
    .run(req.user.org_id, name, str(req.body.code, 'Code', false), str(req.body.email, 'Email', false),
      str(req.body.phone, 'Phone', false), str(req.body.address, 'Address', false),
      str(req.body.gstin, 'GSTIN / Tax ID', false), str(req.body.notes, 'Notes', false)).lastInsertRowid;
  audit(req, 'customer', id, 'create', { name });
  return { id };
}));

app.put('/api/customers/:id', auth, role('planner'), wrap((req) => {
  const c = getCustomer(req.user.org_id, Number(req.params.id));
  const name = req.body.name === undefined ? c.name : str(req.body.name, 'Customer name');
  if (db.prepare('SELECT 1 FROM customers WHERE org_id=? AND name=? AND id<>?').get(req.user.org_id, name, c.id)) throw bad('Customer already exists');
  const active = req.body.active === undefined ? c.active : (req.body.active ? 1 : 0);
  db.prepare('UPDATE customers SET name=?,code=?,email=?,phone=?,address=?,gstin=?,notes=?,active=? WHERE id=?')
    .run(name, req.body.code === undefined ? c.code : str(req.body.code, 'Code', false),
      req.body.email === undefined ? c.email : str(req.body.email, 'Email', false),
      req.body.phone === undefined ? c.phone : str(req.body.phone, 'Phone', false),
      req.body.address === undefined ? c.address : str(req.body.address, 'Address', false),
      req.body.gstin === undefined ? c.gstin : str(req.body.gstin, 'GSTIN / Tax ID', false),
      req.body.notes === undefined ? c.notes : str(req.body.notes, 'Notes', false), active, c.id);
  audit(req, 'customer', c.id, 'update', { name, active });
  return { ok: true };
}));

function cleanShipLines(orgId, rawLines) {
  const lines = Array.isArray(rawLines) ? rawLines : null;
  if (!lines || !lines.length) throw bad('At least one shipment line is required');
  return lines.map((l) => {
    const it = getItem(orgId, Number(l.item_id));
    if (!it.active) throw bad(`Item ${it.sku} is inactive`);
    const unitPrice = nonNegNum(l.unit_price, 'Unit price', Number(it.unit_price || 0));
    const discountPct = pctNum(l.discount_pct, 'Discount %', 0);
    const taxRate = pctNum(l.tax_rate, 'Tax %', 0);
    return {
      item_id: it.id, sku: it.sku, qty: posNum(l.qty, 'Quantity'), lot: str(l.lot, 'Lot', false),
      unit_price: unitPrice, discount_pct: discountPct, tax_rate: taxRate,
    };
  });
}

function computeShipmentBill(sh, lines, movements = []) {
  const lotsByItem = new Map();
  for (const m of movements) {
    if (!lotsByItem.has(m.item_id)) lotsByItem.set(m.item_id, []);
    lotsByItem.get(m.item_id).push(`${m.lot || '(no lot)'} (${m.qty})`);
  }
  let subtotal = 0, discountTotal = 0, taxableTotal = 0, taxTotal = 0;
  const billedLines = lines.map((l) => {
    const qty = Number(l.qty || 0);
    const unitPrice = Number(l.unit_price || 0);
    const discountPct = Number(l.discount_pct || 0);
    const taxRate = Number(l.tax_rate || 0);
    const gross = round2(qty * unitPrice);
    const discountAmount = round2(gross * (discountPct / 100));
    const taxableAmount = round2(gross - discountAmount);
    const taxAmount = round2(taxableAmount * (taxRate / 100));
    const lineTotal = round2(taxableAmount + taxAmount);
    subtotal = round2(subtotal + gross);
    discountTotal = round2(discountTotal + discountAmount);
    taxableTotal = round2(taxableTotal + taxableAmount);
    taxTotal = round2(taxTotal + taxAmount);
    const dispatchedLots = l.lot ? [l.lot] : (lotsByItem.get(l.item_id) || []);
    return {
      ...l,
      unit_price: unitPrice,
      discount_pct: discountPct,
      tax_rate: taxRate,
      gross_amount: gross,
      discount_amount: discountAmount,
      taxable_amount: taxableAmount,
      tax_amount: taxAmount,
      line_total: lineTotal,
      dispatched_lots: dispatchedLots,
    };
  });
  const shippingCharge = round2(Number(sh.shipping_charge || 0));
  const grandTotal = round2(taxableTotal + taxTotal + shippingCharge);
  return {
    lines: billedLines,
    bill: {
      invoice_number: sh.invoice_number || ('INV-' + String(sh.seq).padStart(5, '0')),
      invoice_date: sh.invoice_date || sh.ship_date || (sh.created_at ? sh.created_at.slice(0, 10) : new Date().toISOString().slice(0, 10)),
      payment_terms: sh.payment_terms || '',
      tax_label: sh.tax_label || 'GST',
      subtotal,
      discount_total: discountTotal,
      taxable_total: taxableTotal,
      tax_total: taxTotal,
      shipping_charge: shippingCharge,
      grand_total: grandTotal,
    },
  };
}

app.get('/api/shipments', auth, wrap((req) => {
  const params = [req.user.org_id]; let where = 's.org_id=?';
  if (req.query.status) { where += ' AND s.status=?'; params.push(req.query.status); }
  const q = likeParam(req.query.q);
  if (q) { where += " AND (s.number LIKE ? ESCAPE '\\' OR COALESCE(s.invoice_number,'') LIKE ? ESCAPE '\\' OR c.name LIKE ? ESCAPE '\\' OR COALESCE(s.tracking,'') LIKE ? ESCAPE '\\')"; params.push(q, q, q, q); }
  const { limit, offset } = paginate(req, 200, 500);
  params.push(limit, offset);
  return db.prepare(`SELECT s.*, c.name AS customer_name,
    (SELECT COUNT(*) FROM shipment_lines l WHERE l.shipment_id=s.id) AS line_count,
    ROUND(COALESCE(s.shipping_charge,0) + COALESCE((
      SELECT SUM((l.qty * l.unit_price * (1 - COALESCE(l.discount_pct,0)/100.0)) * (1 + COALESCE(l.tax_rate,0)/100.0))
      FROM shipment_lines l WHERE l.shipment_id=s.id
    ),0), 2) AS grand_total
    FROM shipments s JOIN customers c ON c.id=s.customer_id
    WHERE ${where} ORDER BY s.id DESC LIMIT ? OFFSET ?`).all(...params);
}));

app.post('/api/shipments', auth, role('planner'), wrap((req) => {
  const cust = getCustomer(req.user.org_id, Number(req.body.customer_id));
  if (!cust.active) throw bad('Customer is inactive');
  const shipDate = str(req.body.ship_date, 'Ship date', false);
  if (shipDate && !/^\d{4}-\d{2}-\d{2}$/.test(shipDate)) throw bad('Ship date must be YYYY-MM-DD');
  const invoiceDate = str(req.body.invoice_date, 'Invoice date', false);
  if (invoiceDate && !/^\d{4}-\d{2}-\d{2}$/.test(invoiceDate)) throw bad('Invoice date must be YYYY-MM-DD');
  const shippingCharge = nonNegNum(req.body.shipping_charge, 'Shipping charge', 0);
  const paymentTerms = str(req.body.payment_terms, 'Payment terms', false);
  const taxLabel = str(req.body.tax_label, 'Tax label', false) || 'GST';
  const clean = cleanShipLines(req.user.org_id, req.body.lines);
  const out = db.transaction(() => {
    const seq = nextSeq('shipments', req.user.org_id);
    const number = 'SHP-' + String(seq).padStart(5, '0');
    const invoiceNumber = str(req.body.invoice_number, 'Invoice number', false) || ('INV-' + String(seq).padStart(5, '0'));
    const id = db.prepare(`INSERT INTO shipments
      (org_id,seq,number,customer_id,ship_date,tracking,notes,invoice_number,invoice_date,payment_terms,shipping_charge,tax_label,created_by)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`)
      .run(req.user.org_id, seq, number, cust.id, shipDate, str(req.body.tracking, 'Tracking', false),
        str(req.body.notes, 'Notes', false), invoiceNumber, invoiceDate || shipDate || new Date().toISOString().slice(0, 10),
        paymentTerms, shippingCharge, taxLabel, req.user.id).lastInsertRowid;
    const ins = db.prepare('INSERT INTO shipment_lines (org_id,shipment_id,item_id,qty,lot,unit_price,discount_pct,tax_rate) VALUES (?,?,?,?,?,?,?,?)');
    for (const l of clean) ins.run(req.user.org_id, id, l.item_id, l.qty, l.lot, l.unit_price, l.discount_pct, l.tax_rate);
    return { id, number, invoice_number: invoiceNumber };
  })();
  audit(req, 'shipment', out.id, 'create', { number: out.number, invoice_number: out.invoice_number, customer: cust.name, lines: clean.length });
  return out;
}));

app.get('/api/shipments/:id', auth, wrap((req) => {
  const sh = getShipment(req.user.org_id, Number(req.params.id));
  const org = db.prepare('SELECT id, name, gstin, address, phone FROM orgs WHERE id=?').get(req.user.org_id);
  const customer = getCustomer(req.user.org_id, sh.customer_id);
  const rawLines = db.prepare(`SELECT l.*, i.sku, i.name, i.uom FROM shipment_lines l JOIN items i ON i.id=l.item_id
    WHERE l.org_id=? AND l.shipment_id=? ORDER BY l.id`).all(req.user.org_id, sh.id);
  const movements = db.prepare(`SELECT m.item_id, i.sku, m.lot, -m.qty AS qty, m.created_at, u.name AS user_name FROM stock_movements m
    JOIN items i ON i.id=m.item_id LEFT JOIN users u ON u.id=m.user_id
    WHERE m.org_id=? AND m.shipment_id=? ORDER BY m.id`).all(req.user.org_id, sh.id);
  const { lines, bill } = computeShipmentBill(sh, rawLines, movements);
  return { ...sh, org, customer, lines, movements, bill };
}));

app.put('/api/shipments/:id', auth, role('planner'), wrap((req) => {
  const sh = getShipment(req.user.org_id, Number(req.params.id));
  if (sh.status !== 'draft') throw bad(`Cannot edit a shipment that is ${sh.status}`);
  const shipDate = req.body.ship_date === undefined ? sh.ship_date : str(req.body.ship_date, 'Ship date', false);
  if (shipDate && !/^\d{4}-\d{2}-\d{2}$/.test(shipDate)) throw bad('Ship date must be YYYY-MM-DD');
  const tracking = req.body.tracking === undefined ? sh.tracking : str(req.body.tracking, 'Tracking', false);
  const notes = req.body.notes === undefined ? sh.notes : str(req.body.notes, 'Notes', false);
  const clean = req.body.lines !== undefined ? cleanShipLines(req.user.org_id, req.body.lines) : null;
  db.transaction(() => {
    db.prepare('UPDATE shipments SET ship_date=?, tracking=?, notes=? WHERE id=?').run(shipDate, tracking, notes, sh.id);
    if (clean) {
      db.prepare('DELETE FROM shipment_lines WHERE org_id=? AND shipment_id=?').run(req.user.org_id, sh.id);
      const ins = db.prepare('INSERT INTO shipment_lines (org_id,shipment_id,item_id,qty,lot,unit_price,discount_pct,tax_rate) VALUES (?,?,?,?,?,?,?,?)');
      for (const l of clean) ins.run(req.user.org_id, sh.id, l.item_id, l.qty, l.lot, l.unit_price, l.discount_pct, l.tax_rate);
    }
  })();
  audit(req, 'shipment', sh.id, 'update', { ship_date: shipDate, tracking });
  return { ok: true };
}));

app.put('/api/shipments/:id/invoice', auth, role('planner'), wrap((req) => {
  const sh = getShipment(req.user.org_id, Number(req.params.id));
  if (sh.status === 'cancelled') throw bad('Cannot update billing details on a cancelled shipment');
  const invoiceNumber = req.body.invoice_number === undefined ? (sh.invoice_number || ('INV-' + String(sh.seq).padStart(5, '0'))) : str(req.body.invoice_number, 'Invoice number');
  const invoiceDate = req.body.invoice_date === undefined ? sh.invoice_date : str(req.body.invoice_date, 'Invoice date', false);
  if (invoiceDate && !/^\d{4}-\d{2}-\d{2}$/.test(invoiceDate)) throw bad('Invoice date must be YYYY-MM-DD');
  const paymentTerms = req.body.payment_terms === undefined ? sh.payment_terms : str(req.body.payment_terms, 'Payment terms', false);
  const shippingCharge = req.body.shipping_charge === undefined ? Number(sh.shipping_charge || 0) : nonNegNum(req.body.shipping_charge, 'Shipping charge', 0);
  const taxLabel = req.body.tax_label === undefined ? (sh.tax_label || 'GST') : (str(req.body.tax_label, 'Tax label', false) || 'GST');
  const notes = req.body.notes === undefined ? sh.notes : str(req.body.notes, 'Notes', false);
  const lineUpdates = Array.isArray(req.body.lines) ? req.body.lines : null;

  db.transaction(() => {
    db.prepare('UPDATE shipments SET invoice_number=?, invoice_date=?, payment_terms=?, shipping_charge=?, tax_label=?, notes=? WHERE id=?')
      .run(invoiceNumber, invoiceDate, paymentTerms, shippingCharge, taxLabel, notes, sh.id);
    if (lineUpdates) {
      const upd = db.prepare('UPDATE shipment_lines SET unit_price=?, discount_pct=?, tax_rate=? WHERE id=? AND shipment_id=? AND org_id=?');
      for (const l of lineUpdates) {
        upd.run(
          nonNegNum(l.unit_price, 'Unit price', 0),
          pctNum(l.discount_pct, 'Discount %', 0),
          pctNum(l.tax_rate, 'Tax %', 0),
          Number(l.id), sh.id, req.user.org_id
        );
      }
    }
  })();
  audit(req, 'shipment', sh.id, 'update_invoice', { invoice_number: invoiceNumber, shipping_charge: shippingCharge });
  return { ok: true, invoice_number: invoiceNumber };
}));

app.post('/api/shipments/:id/cancel', auth, role('planner'), wrap((req) => {
  const sh = getShipment(req.user.org_id, Number(req.params.id));
  if (sh.status !== 'draft') throw bad(`Cannot cancel a shipment that is ${sh.status}`);
  db.prepare("UPDATE shipments SET status='cancelled' WHERE id=?").run(sh.id);
  audit(req, 'shipment', sh.id, 'cancel');
  return { ok: true, status: 'cancelled' };
}));

app.post('/api/shipments/:id/ship', auth, role('planner', 'operator'), wrap((req) => {
  const trackingIn = req.body.tracking === undefined ? undefined : str(req.body.tracking, 'Tracking', false);
  const shipDateIn = req.body.ship_date === undefined ? undefined : str(req.body.ship_date, 'Ship date', false);
  if (shipDateIn && !/^\d{4}-\d{2}-\d{2}$/.test(shipDateIn)) throw bad('Ship date must be YYYY-MM-DD');
  const out = db.transaction(() => {
    const sh = getShipment(req.user.org_id, Number(req.params.id));
    if (sh.status !== 'draft') throw bad(`Cannot ship a shipment that is ${sh.status}`);
    const cust = getCustomer(req.user.org_id, sh.customer_id);
    const lines = db.prepare(`SELECT l.*, i.sku FROM shipment_lines l JOIN items i ON i.id=l.item_id
      WHERE l.org_id=? AND l.shipment_id=? ORDER BY l.id`).all(req.user.org_id, sh.id);
    if (!lines.length) throw bad('Shipment has no lines');
    const mv = db.prepare("INSERT INTO stock_movements (org_id,item_id,type,qty,lot,note,shipment_id,user_id) VALUES (?,?,'issue',?,?,?,?,?)");
    const shipped = [];
    for (const l of lines) {
      for (const s of allocate(req.user.org_id, { id: l.item_id, sku: l.sku }, l.qty, l.lot, !!l.lot)) {
        mv.run(req.user.org_id, l.item_id, -s.qty, s.lot, `Shipped ${sh.number} to ${cust.name}`, sh.id, req.user.id);
        shipped.push({ sku: l.sku, lot: s.lot, qty: s.qty });
      }
    }
    const tracking = trackingIn === undefined ? sh.tracking : trackingIn;
    const shipDate = shipDateIn === undefined ? (sh.ship_date || new Date().toISOString().slice(0, 10)) : shipDateIn;
    db.prepare("UPDATE shipments SET status='shipped', tracking=?, ship_date=?, shipped_at=CURRENT_TIMESTAMP WHERE id=?")
      .run(tracking, shipDate, sh.id);
    return { sh, cust, shipped, tracking, shipDate };
  })();
  audit(req, 'shipment', out.sh.id, 'ship', { customer: out.cust.name, tracking: out.tracking, shipped: out.shipped });
  return { ok: true, status: 'shipped', shipped: out.shipped };
}));

function analyzeOpenWorkOrders(orgId) {
  const openWOs = db.prepare(`
    SELECT w.id, w.number, w.item_id, w.qty, w.produced_qty, w.scrap_qty, w.status, w.due_date, w.lot,
      i.sku, i.name AS item_name, i.uom,
      CASE WHEN w.due_date IS NOT NULL AND w.due_date < date('now') THEN 1 ELSE 0 END AS is_overdue
    FROM work_orders w JOIN items i ON i.id=w.item_id
    WHERE w.org_id=? AND w.status IN ('planned','released','in_progress')
    ORDER BY CASE w.status WHEN 'in_progress' THEN 0 WHEN 'released' THEN 1 ELSE 2 END, COALESCE(w.due_date, '9999-12-31'), w.id
  `).all(orgId);
  const blockedWOs = [], readyPlannedWOs = [], shortageTotals = new Map();
  const woDetails = [];
  for (const wo of openWOs) {
    const rem = Math.max(0, Number(wo.qty) - Number(wo.produced_qty) - Number(wo.scrap_qty));
    const shorts = rem > 0 ? explodeBom(orgId, { id: wo.item_id }, rem).rollup.filter((r) => r.short > 0) : [];
    if (shorts.length) {
      blockedWOs.push({ id: wo.id, number: wo.number, sku: wo.sku, status: wo.status, rem_qty: rem, shortages: shorts });
      for (const s of shorts) {
        if (!shortageTotals.has(s.sku)) shortageTotals.set(s.sku, { component_id: s.component_id, sku: s.sku, name: s.name, uom: s.uom, total_short: 0, available: s.available, held: s.held });
        shortageTotals.get(s.sku).total_short += s.short;
      }
    } else if (wo.status === 'planned' && rem > 0) {
      readyPlannedWOs.push({ id: wo.id, number: wo.number, sku: wo.sku });
    }
    woDetails.push({
      id: wo.id, number: wo.number, item_id: wo.item_id, sku: wo.sku, item_name: wo.item_name, uom: wo.uom,
      qty: wo.qty, produced_qty: wo.produced_qty, scrap_qty: wo.scrap_qty, status: wo.status,
      due_date: wo.due_date, lot: wo.lot, is_overdue: Boolean(wo.is_overdue), is_blocked: shorts.length > 0, shortages: shorts,
    });
  }
  return { openWOs, woDetails, blockedWOs, readyPlannedWOs, shortageTotals };
}

// ----- dashboard -----
app.get('/api/dashboard', auth, wrap((req) => {
  const o = req.user.org_id;
  const wos = db.prepare('SELECT status, COUNT(*) AS n FROM work_orders WHERE org_id=? GROUP BY status').all(o);
  const overdue = db.prepare("SELECT COUNT(*) AS n FROM work_orders WHERE org_id=? AND status IN ('planned','released','in_progress') AND due_date IS NOT NULL AND due_date < date('now')").get(o).n;
  const low = db.prepare(`SELECT * FROM (
      SELECT i.id, i.sku, i.name, i.uom, i.reorder_point,
      COALESCE((SELECT SUM(qty) FROM stock_movements m WHERE m.item_id=i.id AND m.org_id=i.org_id),0) AS on_hand
      FROM items i WHERE i.org_id=? AND i.active=1 AND i.reorder_point>0) WHERE on_hand <= reorder_point ORDER BY on_hand`).all(o);
  const insp = db.prepare("SELECT result, COUNT(*) AS n FROM inspections WHERE org_id=? AND created_at >= datetime('now','-30 days') GROUP BY result").all(o);
  const ncrs = db.prepare('SELECT status, COUNT(*) AS n FROM ncrs WHERE org_id=? GROUP BY status').all(o);
  const out30 = db.prepare("SELECT COALESCE(SUM(produced_qty),0) AS produced, COALESCE(SUM(scrap_qty),0) AS scrap FROM work_orders WHERE org_id=? AND status='completed' AND completed_at >= datetime('now','-30 days')").get(o);
  const pass = (insp.find(r => r.result === 'pass') || { n: 0 }).n, fail = (insp.find(r => r.result === 'fail') || { n: 0 }).n;
  const held_lots = db.prepare(`SELECT * FROM (
      SELECT q.item_id, i.sku, i.name, i.uom, q.lot, q.hold_reason,
      COALESCE((SELECT SUM(m.qty) FROM stock_movements m WHERE m.org_id=q.org_id AND m.item_id=q.item_id AND m.lot IS q.lot),0) AS balance
      FROM lot_quality q JOIN items i ON i.id=q.item_id WHERE q.org_id=? AND q.status='on_hold') WHERE balance > 0 ORDER BY item_id, lot`).all(o);
  const pending_lots_all = db.prepare(`SELECT * FROM (
      SELECT m.item_id, i.sku, i.name, i.uom, m.lot, SUM(m.qty) AS balance, COALESCE(q.status,'pending_inspection') AS quality_status
      FROM stock_movements m JOIN items i ON i.id=m.item_id
      LEFT JOIN lot_quality q ON q.org_id=m.org_id AND q.item_id=m.item_id AND q.lot IS m.lot
      WHERE m.org_id=? AND m.lot IS NOT NULL
      GROUP BY m.item_id, m.lot HAVING SUM(m.qty) > 1e-9
    ) WHERE quality_status='pending_inspection' ORDER BY sku, lot`).all(o);
  const { woDetails, blockedWOs, readyPlannedWOs } = analyzeOpenWorkOrders(o);
  const draft_shipments = db.prepare(`SELECT s.id, s.number, c.name AS customer_name, s.created_at,
      (SELECT COUNT(*) FROM shipment_lines sl WHERE sl.shipment_id=s.id) AS line_count
      FROM shipments s JOIN customers c ON c.id=s.customer_id
      WHERE s.org_id=? AND s.status='draft' ORDER BY s.id DESC LIMIT 12`).all(o);
  const open_pos = db.prepare(`SELECT p.id, p.number, s.name AS supplier_name, p.status, p.expected_date,
      (SELECT COUNT(*) FROM po_lines pl WHERE pl.po_id=p.id) AS line_count
      FROM purchase_orders p JOIN suppliers s ON s.id=p.supplier_id
      WHERE p.org_id=? AND p.status IN ('draft','ordered','partial')
      ORDER BY CASE p.status WHEN 'partial' THEN 0 WHEN 'ordered' THEN 1 ELSE 2 END, COALESCE(p.expected_date,'9999-12-31'), p.id DESC LIMIT 12`).all(o);
  const open_ncrs = db.prepare(`SELECT n.id, n.number, n.title, n.severity, i.sku, w.number AS wo_number, n.created_at
      FROM ncrs n LEFT JOIN items i ON i.id=n.item_id LEFT JOIN work_orders w ON w.id=n.wo_id
      WHERE n.org_id=? AND n.status='open'
      ORDER BY CASE n.severity WHEN 'critical' THEN 0 WHEN 'major' THEN 1 ELSE 2 END, n.id DESC LIMIT 15`).all(o);
  const setup = {
    items: db.prepare('SELECT COUNT(*) AS n FROM items WHERE org_id=?').get(o).n,
    boms: db.prepare('SELECT COUNT(*) AS n FROM bom_lines WHERE org_id=?').get(o).n,
    movements: db.prepare('SELECT COUNT(*) AS n FROM stock_movements WHERE org_id=?').get(o).n,
    work_orders: db.prepare('SELECT COUNT(*) AS n FROM work_orders WHERE org_id=?').get(o).n,
    inspections: db.prepare('SELECT COUNT(*) AS n FROM inspections WHERE org_id=?').get(o).n,
    shipments: db.prepare('SELECT COUNT(*) AS n FROM shipments WHERE org_id=?').get(o).n,
  };
  const extraAdmin = ['owner', 'admin'].includes(req.user.role) ? {
    team_summary: {
      total: db.prepare('SELECT COUNT(*) AS n FROM users WHERE org_id=?').get(o).n,
      active: db.prepare('SELECT COUNT(*) AS n FROM users WHERE org_id=? AND active=1').get(o).n,
      reset_requests: db.prepare('SELECT COUNT(DISTINCT pr.user_id) AS n FROM password_resets pr JOIN users u ON u.id=pr.user_id WHERE u.org_id=? AND pr.used_at IS NULL AND pr.expires_at > ?').get(o, Date.now()).n,
    },
    recent_audit: db.prepare(`SELECT a.created_at, u.name AS user_name, a.entity, a.entity_id, a.action
      FROM audit_log a LEFT JOIN users u ON u.id=a.user_id WHERE a.org_id=? ORDER BY a.id DESC LIMIT 8`).all(o),
  } : {};
  return {
    held_lots,
    pending_lots: pending_lots_all.slice(0, 12),
    pending_lots_count: pending_lots_all.length,
    work_orders: Object.fromEntries(['planned', 'released', 'in_progress', 'completed', 'cancelled'].map(s => [s, (wos.find(r => r.status === s) || { n: 0 }).n])),
    active_work_orders: woDetails.slice(0, 25),
    blocked_wos: blockedWOs,
    ready_planned_wos: readyPlannedWOs,
    draft_shipments,
    open_pos,
    open_ncrs,
    overdue, low_stock: low,
    inspections_30d: { pass, fail, pass_rate: pass + fail ? Math.round(100 * pass / (pass + fail)) : null },
    ncrs: { open: (ncrs.find(r => r.status === 'open') || { n: 0 }).n, closed: (ncrs.find(r => r.status === 'closed') || { n: 0 }).n },
    output_30d: { ...out30, scrap_rate: out30.produced + out30.scrap ? Math.round(1000 * out30.scrap / (out30.produced + out30.scrap)) / 10 : null },
    setup,
    ...extraAdmin,
  };
}));

app.post('/api/org/seed-demo', auth, role('planner'), wrap((req) => {
  const o = req.user.org_id;
  if (db.prepare('SELECT COUNT(*) AS n FROM items WHERE org_id=?').get(o).n > 0) {
    throw bad('Sample factory can only be loaded into an empty workspace');
  }
  db.transaction(() => {
    const insItem = db.prepare('INSERT INTO items (org_id,sku,name,uom,type,reorder_point,unit_price) VALUES (?,?,?,?,?,?,?)');
    const alu = insItem.run(o, 'ALU-BAR', 'Aluminum Extrusion Bar', 'kg', 'raw', 25, 320).lastInsertRowid;
    const led = insItem.run(o, 'LED-DRV', 'LED Driver Module 12W', 'pcs', 'raw', 15, 450).lastInsertRowid;
    const hsg = insItem.run(o, 'LAMP-HSG', 'Machined Lamp Housing', 'pcs', 'wip', 0, 780).lastInsertRowid;
    const lamp = insItem.run(o, 'DESK-LAMP', 'LED Desk Lamp Pro', 'pcs', 'finished', 10, 1450).lastInsertRowid;

    const insBom = db.prepare('INSERT INTO bom_lines (org_id,parent_id,component_id,qty) VALUES (?,?,?,?)');
    insBom.run(o, hsg, alu, 1.5);
    insBom.run(o, lamp, hsg, 1);
    insBom.run(o, lamp, led, 1);

    const supId = db.prepare('INSERT INTO suppliers (org_id,name,code,email,phone) VALUES (?,?,?,?,?)')
      .run(o, 'Apex Metals & Electronics', 'SUP-01', 'orders@apexmetals.example', '+91-98200-11223').lastInsertRowid;
    const poSeq = nextSeq('purchase_orders', o);
    const poNum = 'PO-' + String(poSeq).padStart(5, '0');
    const poId = db.prepare("INSERT INTO purchase_orders (org_id,seq,number,supplier_id,status,notes,created_by,ordered_at,received_at) VALUES (?,?,?,?,'received','Initial sample stock order',?,CURRENT_TIMESTAMP,CURRENT_TIMESTAMP)")
      .run(o, poSeq, poNum, supId, req.user.id).lastInsertRowid;
    const insPoL = db.prepare('INSERT INTO po_lines (org_id,po_id,item_id,qty,received_qty,unit_cost) VALUES (?,?,?,?,?,?)');
    insPoL.run(o, poId, alu, 100, 100, 320);
    insPoL.run(o, poId, led, 50, 50, 450);

    const insMv = db.prepare('INSERT INTO stock_movements (org_id,item_id,type,qty,lot,note,wo_id,po_id,user_id) VALUES (?,?,?,?,?,?,?,?,?)');
    insMv.run(o, alu, 'receipt', 100, 'ALU-26-01', `Received from ${poNum}`, null, poId, req.user.id);
    insMv.run(o, led, 'receipt', 50, 'LED-26-01', `Received from ${poNum}`, null, poId, req.user.id);
    insMv.run(o, hsg, 'receipt', 25, 'HSG-26-01', 'Opening machined housings', null, null, req.user.id);

    const w1Seq = nextSeq('work_orders', o), w1Num = 'WO-' + String(w1Seq).padStart(5, '0');
    const w1Id = db.prepare("INSERT INTO work_orders (org_id,seq,number,item_id,qty,status,produced_qty,scrap_qty,lot,notes,created_by,started_at,completed_at) VALUES (?,?,?,?,?,'completed',19,1,?,'Sample completed batch',?,CURRENT_TIMESTAMP,CURRENT_TIMESTAMP)")
      .run(o, w1Seq, w1Num, lamp, 20, 'LAMP-26-01', req.user.id).lastInsertRowid;
    insMv.run(o, hsg, 'consume', -20, 'HSG-26-01', `Consumed by ${w1Num}`, w1Id, null, req.user.id);
    insMv.run(o, led, 'consume', -20, 'LED-26-01', `Consumed by ${w1Num}`, w1Id, null, req.user.id);
    insMv.run(o, lamp, 'produce', 19, 'LAMP-26-01', `Produced by ${w1Num}`, w1Id, null, req.user.id);

    const w2Seq = nextSeq('work_orders', o), w2Num = 'WO-' + String(w2Seq).padStart(5, '0');
    db.prepare("INSERT INTO work_orders (org_id,seq,number,item_id,qty,status,due_date,notes,created_by) VALUES (?,?,?,?,?,'planned',date('now','+5 days'),'Ready for release',?)")
      .run(o, w2Seq, w2Num, hsg, 10, req.user.id);

    db.prepare("INSERT INTO inspections (org_id,type,item_id,wo_id,lot,result,measurements,notes,inspector_id) VALUES (?,'final',?,?,'LAMP-26-01','pass','Luminosity 980 lm','Passed final QA',?)")
      .run(o, lamp, w1Id, req.user.id);
    db.prepare("INSERT INTO lot_quality (org_id,item_id,lot,status,updated_by) VALUES (?,?,?,'released',?)")
      .run(o, lamp, 'LAMP-26-01', req.user.id);

    const custId = db.prepare('INSERT INTO customers (org_id,name,code,email,phone,address,gstin) VALUES (?,?,?,?,?,?,?)')
      .run(o, 'Metro Lighting Retail', 'CUST-01', 'receiving@metrolighting.example', '+91-22-4019-8800', 'Plot 14, MIDC Industrial Estate, Andheri East, Mumbai 400093', '27AABCM1234F1Z5').lastInsertRowid;
    const shSeq = nextSeq('shipments', o), shNum = 'SHP-' + String(shSeq).padStart(5, '0');
    const invNum = 'INV-' + String(shSeq).padStart(5, '0');
    const shId = db.prepare("INSERT INTO shipments (org_id,seq,number,customer_id,status,ship_date,notes,invoice_number,invoice_date,payment_terms,shipping_charge,tax_label,created_by) VALUES (?,?,?,?,'draft',date('now','+2 days'),'Ready to dispatch',?,date('now'),'Net 15',250,'GST',?)")
      .run(o, shSeq, shNum, custId, invNum, req.user.id).lastInsertRowid;
    db.prepare('INSERT INTO shipment_lines (org_id,shipment_id,item_id,qty,lot,unit_price,discount_pct,tax_rate) VALUES (?,?,?,?,?,?,?,?)')
      .run(o, shId, lamp, 5, 'LAMP-26-01', 1450, 0, 18);
  })();
  audit(req, 'org', o, 'seed_demo', { preset: 'led_desk_lamp' });
  return { ok: true, summary: 'Sample LED Desk Lamp factory loaded' };
}));

// ----- owner insights, goals, business actions & AI copilot -----
const GOAL_METRICS = {
  produced_30d: { unit: 'units', lowerIsBetter: false, label: '30-Day Production Target' },
  max_scrap_rate: { unit: '%', lowerIsBetter: true, label: 'Max Scrap Rate Target' },
  min_pass_rate: { unit: '%', lowerIsBetter: false, label: 'Inspection Pass Rate Target' },
  max_overdue_wos: { unit: 'WOs', lowerIsBetter: true, label: 'Max Overdue Work Orders' },
  max_po_spend_30d: { unit: '₹', lowerIsBetter: true, label: '30-Day Purchasing Budget Cap' },
};
const INSIGHTS_LANG_NAMES = { en: 'English', hi: 'Hindi', mr: 'Marathi', gu: 'Gujarati', ta: 'Tamil', es: 'Spanish' };

function actualForMetric(k, metric) {
  if (metric === 'produced_30d') return Number(k.produced_30d || 0);
  if (metric === 'max_scrap_rate') return k.scrap_rate_30d == null ? 0 : Number(k.scrap_rate_30d);
  if (metric === 'min_pass_rate') return k.inspection_pass_rate_30d == null ? 100 : Number(k.inspection_pass_rate_30d);
  if (metric === 'max_overdue_wos') return Number(k.overdue_wos || 0);
  if (metric === 'max_po_spend_30d') return Number(k.po_spend_30d || 0);
  return 0;
}

function evaluateGoals(k, savedGoals) {
  return savedGoals.map((g) => {
    const spec = GOAL_METRICS[g.metric] || { lowerIsBetter: false };
    const actual = actualForMetric(k, g.metric);
    const target = Number(g.target_value);
    const achieved = spec.lowerIsBetter ? actual <= target : actual >= target;
    let progress_pct;
    if (spec.lowerIsBetter) {
      progress_pct = actual <= target ? 100 : (target <= 0 ? Math.max(10, Math.round(100 / (1 + actual))) : Math.min(99, Math.round((100 * target) / actual)));
    } else {
      progress_pct = target <= 0 ? 100 : Math.min(100, Math.round((100 * actual) / target));
    }
    const status = achieved ? 'achieved' : (progress_pct >= 70 ? 'on_track' : 'at_risk');
    return { ...g, target_value: target, actual_value: actual, progress_pct, status, lower_is_better: spec.lowerIsBetter };
  });
}

function suggestGoals(k, savedGoals) {
  const activeMetrics = new Set(savedGoals.map((g) => g.metric));
  const outTarget = k.produced_30d > 0 ? Math.ceil((k.produced_30d * 1.2) / 10) * 10 : 50;
  const scrapTarget = k.scrap_rate_30d != null && k.scrap_rate_30d > 2 ? Math.max(1, Math.round((k.scrap_rate_30d * 0.6) * 10) / 10) : 1.5;
  const passTarget = k.inspection_pass_rate_30d != null && k.inspection_pass_rate_30d < 90 ? 95 : 98;
  const budgetTarget = k.po_spend_30d > 0 ? Math.ceil((k.po_spend_30d * 1.1) / 1000) * 1000 : 50000;

  const candidates = [
    {
      metric: 'produced_30d',
      title: `Produce ${outTarget} units / 30 days`,
      target_value: outTarget,
      unit: 'units',
      rationale: k.produced_30d > 0 ? `Baseline is ${k.produced_30d} units in 30d (+20% stretch target).` : 'Starter monthly production benchmark for a new workspace.',
    },
    {
      metric: 'max_scrap_rate',
      title: `Keep scrap rate ≤ ${scrapTarget}%`,
      target_value: scrapTarget,
      unit: '%',
      rationale: k.scrap_rate_30d != null ? `Current 30d scrap rate is ${k.scrap_rate_30d}%.` : 'Industry benchmark for lean discrete manufacturing.',
    },
    {
      metric: 'min_pass_rate',
      title: `Inspection pass rate ≥ ${passTarget}%`,
      target_value: passTarget,
      unit: '%',
      rationale: k.inspection_pass_rate_30d != null ? `Current 30d pass rate is ${k.inspection_pass_rate_30d}%.` : 'Quality benchmark to minimize rework and holds.',
    },
    {
      metric: 'max_overdue_wos',
      title: 'Zero overdue work orders',
      target_value: 0,
      unit: 'WOs',
      rationale: k.overdue_wos > 0 ? `${k.overdue_wos} work order(s) are currently overdue.` : 'Keep shop-floor schedule 100% on time.',
    },
    {
      metric: 'max_po_spend_30d',
      title: `Cap 30d PO spend ≤ ₹${budgetTarget.toLocaleString('en-IN')}`,
      target_value: budgetTarget,
      unit: '₹',
      rationale: k.po_spend_30d > 0 ? `Based on current 30d purchasing spend of ₹${k.po_spend_30d.toLocaleString('en-IN')}.` : 'Suggested monthly purchasing guardrail.',
    },
  ];
  return candidates.filter((c) => !activeMetrics.has(c.metric));
}

function getOwnerAnalytics(orgId) {
  const woCounts = db.prepare('SELECT status, COUNT(*) AS n FROM work_orders WHERE org_id=? GROUP BY status').all(orgId);
  const overdueWOs = db.prepare(`SELECT w.id, w.number, w.qty, w.due_date, w.status, i.sku, i.name AS item_name
    FROM work_orders w JOIN items i ON i.id=w.item_id
    WHERE w.org_id=? AND w.status IN ('planned','released','in_progress') AND w.due_date IS NOT NULL AND w.due_date < date('now')
    ORDER BY w.due_date`).all(orgId);
  const { openWOs, blockedWOs, readyPlannedWOs, shortageTotals } = analyzeOpenWorkOrders(orgId);
  const prodBySku = db.prepare(`SELECT i.sku, i.name, i.uom, COUNT(w.id) AS wo_count,
    COALESCE(SUM(w.produced_qty),0) AS produced, COALESCE(SUM(w.scrap_qty),0) AS scrap
    FROM work_orders w JOIN items i ON i.id=w.item_id
    WHERE w.org_id=? AND w.created_at >= datetime('now','-30 days') AND (w.produced_qty > 0 OR w.scrap_qty > 0)
    GROUP BY i.sku, i.name, i.uom ORDER BY scrap DESC, produced DESC`).all(orgId);
  const poRows = db.prepare(`SELECT p.id, p.status, p.supplier_id,
    CASE WHEN p.created_at >= datetime('now','-30 days') THEN 1 ELSE 0 END AS is_30d,
    COALESCE(l.qty,0) AS qty, COALESCE(l.received_qty,0) AS received_qty, COALESCE(l.unit_cost,0) AS unit_cost
    FROM purchase_orders p LEFT JOIN po_lines l ON l.po_id=p.id
    WHERE p.org_id=? AND p.status <> 'cancelled'`).all(orgId);
  const supRows = db.prepare('SELECT id, name FROM suppliers WHERE org_id=? ORDER BY name').all(orgId);
  const custRows = db.prepare(`SELECT c.id, c.name, sh.id AS ship_id, sh.status AS ship_status, COALESCE(sl.qty,0) AS qty
    FROM customers c LEFT JOIN shipments sh ON sh.customer_id=c.id AND sh.org_id=c.org_id
    LEFT JOIN shipment_lines sl ON sl.shipment_id=sh.id WHERE c.org_id=?`).all(orgId);
  const inspRows = db.prepare(`SELECT n.result, COALESCE(i.sku,'(WO-level)') AS sku, COALESCE(i.name,'') AS name
    FROM inspections n LEFT JOIN items i ON i.id=n.item_id
    WHERE n.org_id=? AND n.created_at >= datetime('now','-30 days')`).all(orgId);
  const openNcrsRaw = db.prepare(`SELECT n.id, n.number, n.title, n.severity, n.item_id, i.sku, w.number AS wo_number, n.created_at
    FROM ncrs n LEFT JOIN items i ON i.id=n.item_id LEFT JOIN work_orders w ON w.id=n.wo_id
    WHERE n.org_id=? AND n.status='open' ORDER BY n.id DESC`).all(orgId);
  const heldLots = db.prepare(`SELECT * FROM (
    SELECT q.item_id, i.sku, i.name, i.uom, q.lot, q.hold_reason,
      COALESCE((SELECT SUM(m.qty) FROM stock_movements m WHERE m.org_id=q.org_id AND m.item_id=q.item_id AND m.lot IS q.lot),0) AS balance
    FROM lot_quality q JOIN items i ON i.id=q.item_id WHERE q.org_id=? AND q.status='on_hold'
  ) WHERE balance > 0 ORDER BY balance DESC`).all(orgId);
  const lowStock = db.prepare(`SELECT * FROM (
    SELECT i.id, i.sku, i.name, i.uom, i.type, i.reorder_point,
      COALESCE((SELECT SUM(m.qty) FROM stock_movements m WHERE m.item_id=i.id AND m.org_id=i.org_id),0) AS on_hand
    FROM items i WHERE i.org_id=? AND i.active=1 AND i.reorder_point>0
  ) WHERE on_hand <= reorder_point ORDER BY (reorder_point - on_hand) DESC`).all(orgId);
  const draftShipments = db.prepare(`SELECT s.id, s.number, s.ship_date, c.name AS customer_name
    FROM shipments s JOIN customers c ON c.id=s.customer_id
    WHERE s.org_id=? AND s.status='draft' ORDER BY s.id`).all(orgId);
  const savedGoals = db.prepare('SELECT * FROM company_goals WHERE org_id=? ORDER BY id').all(orgId);
  const firstSupplier = db.prepare('SELECT id, name FROM suppliers WHERE org_id=? AND active=1 ORDER BY id LIMIT 1').get(orgId);

  const sevOrder = { critical: 0, major: 1, minor: 2 };
  const openNcrs = [...openNcrsRaw].sort((a, b) => (sevOrder[a.severity] ?? 9) - (sevOrder[b.severity] ?? 9) || b.id - a.id);

  let spend30d = 0, openPoValue = 0;
  const openPoIds = new Set();
  const supMap = new Map(supRows.map((s) => [s.id, { id: s.id, name: s.name, po_ids: new Set(), total_spend: 0, pending_value: 0 }]));
  for (const r of poRows) {
    const lineVal = Number(r.qty) * Number(r.unit_cost);
    const remVal = Math.max(0, Number(r.qty) - Number(r.received_qty)) * Number(r.unit_cost);
    if (r.is_30d) spend30d += lineVal;
    if (r.status === 'ordered' || r.status === 'partial') {
      openPoValue += remVal;
      openPoIds.add(r.id);
    }
    const sup = supMap.get(r.supplier_id);
    if (sup) {
      sup.po_ids.add(r.id);
      sup.total_spend += lineVal;
      if (r.status === 'ordered' || r.status === 'partial') sup.pending_value += remVal;
    }
  }
  const supplierSpend = [...supMap.values()]
    .map((s) => ({ id: s.id, name: s.name, po_count: s.po_ids.size, total_spend: s.total_spend, pending_value: s.pending_value }))
    .sort((a, b) => b.total_spend - a.total_spend || b.po_count - a.po_count);

  const custMap = new Map();
  for (const r of custRows) {
    if (!custMap.has(r.id)) custMap.set(r.id, { id: r.id, name: r.name, ship_ids: new Set(), draft_ids: new Set(), shipped_units: 0 });
    const c = custMap.get(r.id);
    if (r.ship_id) {
      c.ship_ids.add(r.ship_id);
      if (r.ship_status === 'shipped') c.shipped_units += Number(r.qty);
      if (r.ship_status === 'draft') c.draft_ids.add(r.ship_id);
    }
  }
  const customerShip = [...custMap.values()]
    .map((c) => ({ id: c.id, name: c.name, shipment_count: c.ship_ids.size, shipped_units: c.shipped_units, draft_shipments: c.draft_ids.size }))
    .sort((a, b) => b.shipped_units - a.shipped_units || b.shipment_count - a.shipment_count);

  const inspMap = new Map();
  for (const r of inspRows) {
    if (!inspMap.has(r.sku)) inspMap.set(r.sku, { sku: r.sku, name: r.name, total: 0, pass_count: 0, fail_count: 0 });
    const x = inspMap.get(r.sku);
    x.total++;
    if (r.result === 'pass') x.pass_count++;
    else x.fail_count++;
  }
  const inspBySku = [...inspMap.values()].sort((a, b) => b.fail_count - a.fail_count || b.total - a.total);

  const totalProd = prodBySku.reduce((s, r) => s + Number(r.produced), 0);
  const totalScrap = prodBySku.reduce((s, r) => s + Number(r.scrap), 0);
  const totalInsp = inspBySku.reduce((s, r) => s + Number(r.total), 0);
  const totalPass = inspBySku.reduce((s, r) => s + Number(r.pass_count), 0);

  const production = prodBySku.map((r) => ({
    ...r,
    produced: Number(r.produced),
    scrap: Number(r.scrap),
    scrap_rate: (Number(r.produced) + Number(r.scrap)) > 0
      ? Math.round((1000 * Number(r.scrap)) / (Number(r.produced) + Number(r.scrap))) / 10
      : 0,
  }));
  const qualityBySku = inspBySku.map((r) => ({
    ...r,
    pass_rate: r.total > 0 ? Math.round((100 * r.pass_count) / r.total) : null,
  }));

  const recommendations = [];
  if (overdueWOs.length) {
    recommendations.push({ priority: 'high', area: 'Schedule', text: `${overdueWOs.length} overdue work order(s): ${overdueWOs.slice(0, 3).map((w) => `${w.number} (${w.sku})`).join(', ')}.`, link: '#/wo' });
  }
  if (heldLots.length) {
    recommendations.push({ priority: 'high', area: 'Quality Hold', text: `${heldLots.length} lot(s) on quality hold blocking usable stock (${heldLots.slice(0, 3).map((l) => `${l.sku} ${l.lot}: ${l.balance} ${l.uom}`).join(', ')}).`, link: '#/quality' });
  }
  if (blockedWOs.length) {
    const topShort = [...shortageTotals.values()].sort((a, b) => b.total_short - a.total_short).slice(0, 3);
    recommendations.push({ priority: 'high', area: 'Materials', text: `${blockedWOs.length} open work order(s) have raw material shortages (${topShort.map((s) => `${s.sku}: short ${s.total_short} ${s.uom}`).join(', ')}).`, link: '#/po' });
  }
  const critNcrs = openNcrs.filter((n) => n.severity !== 'minor');
  if (critNcrs.length) {
    recommendations.push({ priority: 'medium', area: 'NCR', text: `${critNcrs.length} major/critical open NCR(s) need corrective action (${critNcrs.slice(0, 3).map((n) => n.number).join(', ')}).`, link: '#/quality' });
  }
  if (lowStock.length) {
    recommendations.push({ priority: 'medium', area: 'Inventory', text: `${lowStock.length} active SKU(s) are at or below reorder point (${lowStock.slice(0, 3).map((i) => i.sku).join(', ')}).`, link: '#/po' });
  }
  if (draftShipments.length) {
    recommendations.push({ priority: 'low', area: 'Fulfillment', text: `${draftShipments.length} draft shipment(s) awaiting dispatch (${draftShipments.slice(0, 3).map((s) => `${s.number} → ${s.customer_name}`).join(', ')}).`, link: '#/ship' });
  }

  const kpis = {
    work_orders: Object.fromEntries(['planned', 'released', 'in_progress', 'completed', 'cancelled'].map((s) => [s, (woCounts.find((r) => r.status === s) || { n: 0 }).n])),
    overdue_wos: overdueWOs.length,
    blocked_wos: blockedWOs.length,
    ready_planned_wos: readyPlannedWOs.length,
    produced_30d: totalProd,
    scrap_30d: totalScrap,
    scrap_rate_30d: (totalProd + totalScrap) > 0 ? Math.round((1000 * totalScrap) / (totalProd + totalScrap)) / 10 : null,
    inspection_pass_rate_30d: totalInsp > 0 ? Math.round((100 * totalPass) / totalInsp) : null,
    open_ncrs: openNcrs.length,
    held_lots_count: heldLots.length,
    po_spend_30d: spend30d,
    open_po_value: openPoValue,
    open_pos: openPoIds.size,
    draft_shipments: draftShipments.length,
  };

  const goals = evaluateGoals(kpis, savedGoals);
  const suggested_goals = suggestGoals(kpis, savedGoals);

  const suggested_actions = [];
  if (readyPlannedWOs.length) {
    suggested_actions.push({
      type: 'release_ready_wos',
      title: `Release ${readyPlannedWOs.length} ready work order(s)`,
      detail: `Materials are 100% available for ${readyPlannedWOs.slice(0, 4).map((w) => w.number).join(', ')}.`,
      button: 'Release WOs',
    });
  }
  const restockCount = new Set([...shortageTotals.values()].map((s) => s.component_id).concat(lowStock.map((i) => i.id))).size;
  if (firstSupplier && (shortageTotals.size > 0 || lowStock.length > 0)) {
    suggested_actions.push({
      type: 'draft_po_shortages',
      title: `Draft PO to ${firstSupplier.name} for shortages / low stock`,
      detail: `Creates a draft purchase order covering ${Math.max(shortageTotals.size, lowStock.length, restockCount)} short or low-stock item(s).`,
      button: 'Draft Purchase Order',
    });
  }
  const openNcrItemIds = new Set(openNcrs.map((n) => n.item_id).filter(Boolean));
  const unescalatedHolds = heldLots.filter((l) => !openNcrItemIds.has(l.item_id));
  if (unescalatedHolds.length) {
    suggested_actions.push({
      type: 'escalate_held_lots',
      title: `Open NCR(s) for ${unescalatedHolds.length} unescalated held lot(s)`,
      detail: `Flags ${unescalatedHolds.slice(0, 3).map((l) => `${l.sku} (${l.lot})`).join(', ')} for corrective action.`,
      button: 'Open NCRs',
    });
  }

  return {
    generated_at: new Date().toISOString(),
    ai_provider: process.env.GEMINI_API_KEY ? 'gemini' : (process.env.OPENAI_API_KEY ? 'openai' : 'built_in'),
    kpis,
    goals,
    suggested_goals,
    suggested_actions,
    recommendations,
    overdue_wos: overdueWOs,
    blocked_wos: blockedWOs,
    ready_planned_wos: readyPlannedWOs,
    shortage_totals: [...shortageTotals.values()],
    production_30d: production,
    quality_30d: qualityBySku,
    open_ncrs: openNcrs,
    held_lots: heldLots,
    low_stock: lowStock,
    suppliers: supplierSpend,
    customers: customerShip,
    draft_shipments: draftShipments,
  };
}

function deterministicAnalyst(a, question) {
  const q = String(question || '').toLowerCase();
  const k = a.kpis;
  const fmt = (n) => Number(n || 0).toLocaleString('en-IN', { maximumFractionDigits: 2 });
  const lines = [];
  const addSection = (title, items) => {
    if (lines.length) lines.push('');
    lines.push(title, ...items);
  };

  if (/bottleneck|block|shortage|\bshort\b|overdue|delay|\bbuy\b|restock|low stock|material need/.test(q)) {
    const sec = [`- **Blocked Work Orders**: ${k.blocked_wos} open WO(s) have material shortages; **${k.overdue_wos}** WO(s) are overdue.`];
    if (a.shortage_totals.length) {
      sec.push(`- **Top Shortages**: ${a.shortage_totals.slice(0, 5).map((s) => `${s.sku} (short ${fmt(s.total_short)} ${s.uom}, ${fmt(s.available)} avail${s.held > 0 ? `, ${fmt(s.held)} on hold` : ''})`).join('; ')}.`);
    }
    if (a.low_stock.length) {
      sec.push(`- **Low Stock Alerts**: ${a.low_stock.slice(0, 5).map((i) => `${i.sku} (${fmt(i.on_hand)}/${fmt(i.reorder_point)} ${i.uom})`).join(', ')}.`);
    }
    if (!a.shortage_totals.length && !a.overdue_wos.length && !a.low_stock.length) {
      sec.push('- No material shortages, overdue WOs, or low-stock alerts right now.');
    }
    addSection('**Bottlenecks & Material Needs**', sec);
  }
  if (/produc|output|manufactur|\bwo\b|\bwos\b|work order/.test(q)) {
    const sec = [
      `- **Work Orders**: ${k.work_orders.in_progress} running, ${k.work_orders.released} released, ${k.work_orders.planned} planned (${k.overdue_wos} overdue, ${k.blocked_wos} material-blocked).`,
      `- **30-Day Output**: ${fmt(k.produced_30d)} good unit(s) produced, ${fmt(k.scrap_30d)} scrapped (${k.scrap_rate_30d ?? 0}% scrap rate).`,
    ];
    if (a.production_30d.length) {
      sec.push(`- **Top Output SKUs**: ${a.production_30d.slice(0, 5).map((p) => `${p.sku} (${fmt(p.produced)} ${p.uom}${p.scrap > 0 ? `, ${p.scrap_rate}% scrap` : ''})`).join('; ')}.`);
    }
    addSection('**Production & Work Orders (30 days)**', sec);
  }
  if (/qualit|scrap|\bncr\b|\bncrs\b|\bhold\b|held|fail|defect|reject|yield/.test(q)) {
    const sec = [
      `- **Output & Scrap**: ${fmt(k.produced_30d)} produced, ${fmt(k.scrap_30d)} scrapped (${k.scrap_rate_30d ?? 0}% scrap rate).`,
      `- **Inspection Pass Rate**: ${k.inspection_pass_rate_30d == null ? 'No inspections recorded in 30d' : `${k.inspection_pass_rate_30d}%`}.`,
    ];
    if (a.held_lots.length) {
      sec.push(`- **Lots on Hold (${a.held_lots.length})**: ${a.held_lots.slice(0, 5).map((l) => `${l.sku} lot ${l.lot} (${fmt(l.balance)} ${l.uom} — ${l.hold_reason})`).join('; ')}.`);
    }
    if (a.open_ncrs.length) {
      sec.push(`- **Open NCRs (${a.open_ncrs.length})**: ${a.open_ncrs.slice(0, 5).map((n) => `${n.number} [${n.severity}] ${n.title}`).join('; ')}.`);
    }
    if (a.production_30d.some((p) => p.scrap > 0)) {
      const top = [...a.production_30d].sort((x, y) => y.scrap_rate - x.scrap_rate)[0];
      sec.push(`- **Highest Scrap SKU**: ${top.sku} at ${top.scrap_rate}% (${fmt(top.scrap)} ${top.uom} scrapped).`);
    }
    addSection('**Quality & Scrap Analysis (30 days)**', sec);
  }
  if (/spend|\bcost\b|\bcosts\b|money|purchas|supplier|\bpo\b|\bpos\b|vendor|cash/.test(q)) {
    const sec = [
      `- **30-Day PO Spend**: ₹${fmt(k.po_spend_30d)} across active/completed POs.`,
      `- **Open PO Value Awaiting Receipt**: ₹${fmt(k.open_po_value)} across ${k.open_pos} open PO(s).`,
    ];
    if (a.suppliers.length) {
      sec.push(`- **Top Suppliers**: ${a.suppliers.slice(0, 5).map((s) => `${s.name} (₹${fmt(s.total_spend)}, ${s.po_count} POs)`).join('; ')}.`);
    }
    addSection('**Purchasing & Supplier Spend**', sec);
  }
  if (/ship|customer|deliver|fulfill|dispatch|sales/.test(q)) {
    const sec = [`- **Pending Draft Shipments**: ${k.draft_shipments} awaiting dispatch.`];
    if (a.customers.length) {
      sec.push(`- **Top Customers**: ${a.customers.slice(0, 5).map((c) => `${c.name} (${fmt(c.shipped_units)} units shipped, ${c.draft_shipments} draft)`).join('; ')}.`);
    }
    if (a.draft_shipments.length) {
      sec.push(`- **Next to Ship**: ${a.draft_shipments.slice(0, 5).map((s) => `${s.number} → ${s.customer_name}`).join(', ')}.`);
    }
    addSection('**Customer Fulfillment & Shipments**', sec);
  }
  if (/goal|target|\bkpi\b|\bkpis\b|benchmark|\baim\b/.test(q)) {
    const sec = [];
    if (a.goals.length) {
      sec.push(`- **Active Targets**: ${a.goals.map((g) => `${g.title} (${g.actual_value}/${g.target_value} ${g.unit} · ${g.status.replace('_', ' ')})`).join('; ')}.`);
    } else {
      sec.push('- **Active Targets**: None set yet.');
    }
    if (a.suggested_goals.length) {
      sec.push(`- **Recommended Targets**: ${a.suggested_goals.slice(0, 4).map((g) => `${g.title} (${g.rationale})`).join('; ')}.`);
    }
    addSection('**Company Goals & AI Target Suggestions**', sec);
  }
  if (/action|\bfix\b|recommend|\bdo\b|improve|influence/.test(q)) {
    const sec = a.suggested_actions.length
      ? a.suggested_actions.map((actItem) => `- **${actItem.title}**: ${actItem.detail}`)
      : ['- Operations are running smoothly; no automated actions queued right now.'];
    addSection('**Recommended Business Actions**', sec);
  }
  if (!lines.length || /summary|overview|executive/.test(q)) {
    const sec = [
      `- **Work Orders**: ${k.work_orders.in_progress} running, ${k.work_orders.released} released, ${k.work_orders.planned} planned (${k.overdue_wos} overdue, ${k.blocked_wos} material-blocked).`,
      `- **Production & Quality (30d)**: ${fmt(k.produced_30d)} good units, ${fmt(k.scrap_30d)} scrap (${k.scrap_rate_30d ?? 0}%), inspection pass rate ${k.inspection_pass_rate_30d == null ? 'N/A' : k.inspection_pass_rate_30d + '%'}.`,
      `- **Purchasing & Fulfillment**: ₹${fmt(k.po_spend_30d)} PO spend (30d), ₹${fmt(k.open_po_value)} open PO value, ${k.draft_shipments} draft shipment(s).`,
      `- **Risks**: ${k.open_ncrs} open NCR(s), ${k.held_lots_count} lot(s) on quality hold, ${a.low_stock.length} low-stock SKU(s).`,
    ];
    if (a.recommendations.length) {
      sec.push(`- **Top Priority**: ${a.recommendations[0].text}`);
    }
    addSection('**Owner Executive Summary**', sec);
  }
  return lines.join('\n');
}

let cachedGeminiModel = null;

function rankGeminiModels(models) {
  const candidates = (models || [])
    .filter((m) => Array.isArray(m.supportedGenerationMethods) && m.supportedGenerationMethods.includes('generateContent'))
    .map((m) => String(m.name || '').replace(/^models\//, ''))
    .filter((name) => name && !/embedding|imagen|veo|tts|audio|robotics|aqa|bisect|computer-use|-image\b/i.test(name));
  const priority = [
    'gemini-flash-latest',
    'gemini-3-flash-preview',
    'gemini-3-flash',
    'gemini-2.5-flash',
    'gemini-2.5-flash-lite',
    'gemini-2.0-flash',
    'gemini-pro-latest',
    'gemini-3-pro-preview',
    'gemini-2.5-pro',
  ];
  const ordered = [];
  for (const p of priority) {
    if (candidates.includes(p) && !ordered.includes(p)) ordered.push(p);
  }
  const rest = candidates.filter((n) => !ordered.includes(n)).sort((a, b) => {
    const aFlash = /flash/i.test(a) ? 0 : 1;
    const bFlash = /flash/i.test(b) ? 0 : 1;
    if (aFlash !== bFlash) return aFlash - bFlash;
    return b.localeCompare(a);
  });
  return [...ordered, ...rest];
}

async function listGeminiCandidateModels(apiKey) {
  const url = `https://generativelanguage.googleapis.com/v1beta/models?key=${encodeURIComponent(apiKey)}`;
  const r = await fetch(url, { signal: AbortSignal.timeout(10000) });
  if (!r.ok) return [];
  const data = await r.json().catch(() => ({}));
  return rankGeminiModels(data.models);
}

async function callGeminiWithModel(apiKey, model, sys, contents, { temperature = 0.2, json = false } = {}) {
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(apiKey)}`;
  const generationConfig = { temperature };
  if (json) generationConfig.responseMimeType = 'application/json';
  return fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ systemInstruction: { parts: [{ text: sys }] }, contents, generationConfig }),
    signal: AbortSignal.timeout(20000),
  });
}

async function invokeGemini({ sys, contents, temperature = 0.2, json = false }) {
  const apiKey = String(process.env.GEMINI_API_KEY || '').trim();
  if (!apiKey) throw new Error('GEMINI_API_KEY is not configured');
  const envModel = String(process.env.GEMINI_MODEL || '').replace(/^models\//, '').trim();
  const tried = new Set();
  const queue = [cachedGeminiModel || envModel || 'gemini-flash-latest'];
  let listedModels = false;
  let lastError = null;

  while (queue.length && tried.size < 6) {
    const model = queue.shift();
    if (!model || tried.has(model)) continue;
    tried.add(model);

    const r = await callGeminiWithModel(apiKey, model, sys, contents, { temperature, json });
    if (r.ok) {
      const data = await r.json();
      const rawText = data.candidates?.[0]?.content?.parts?.map((p) => p.text).join('') || '';
      if (rawText) {
        cachedGeminiModel = model;
        if (!json) return { text: rawText, model };
        const cleaned = rawText.trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/i, '').trim();
        try {
          return { data: JSON.parse(cleaned), text: rawText, model };
        } catch {
          lastError = new Error(`Gemini API invalid JSON (${model})`);
          continue;
        }
      }
      lastError = new Error(`Gemini API empty response (${model})`);
      break;
    }

    const errBody = await r.json().catch(() => ({}));
    const msg = errBody?.error?.message ? String(errBody.error.message) : '';
    lastError = new Error(`Gemini API ${r.status} (${model})${msg ? `: ${msg.slice(0, 240)}` : ''}`);

    if (r.status === 404 || r.status === 503 || r.status === 429) {
      if (r.status === 404 && cachedGeminiModel === model) cachedGeminiModel = null;
      const hintMatch = msg.match(/use models\/([a-z0-9._-]+)/i);
      const hintedModel = hintMatch ? hintMatch[1].replace(/[.,;:!?]+$/, '') : '';
      if (hintedModel && !tried.has(hintedModel)) {
        queue.unshift(hintedModel);
      }
      if (!listedModels) {
        listedModels = true;
        const candidates = await listGeminiCandidateModels(apiKey);
        for (const c of candidates) {
          if (!tried.has(c) && !queue.includes(c)) queue.push(c);
        }
      }
      continue;
    }
    break;
  }
  throw lastError || new Error('Gemini API call failed');
}

async function callLlm(analytics, question, history, lang = 'en') {
  const langName = INSIGHTS_LANG_NAMES[lang] || 'English';
  const sys = [
    'You are the Owner Data Analyst AI for MES-Lite, speaking directly to the factory owner.',
    'Use ONLY the live JSON factory analytics provided below—never invent SKUs, PO numbers, quantities, or rupees.',
    `Respond in ${langName}. Currency is Indian Rupees (₹). Be concise, quantitative, and highlight risks, bottlenecks, targets, and recommended actions.`,
    `LIVE_FACTORY_ANALYTICS:\n${JSON.stringify(analytics)}`,
  ].join('\n\n');
  const providerErrors = [];

  if (process.env.GEMINI_API_KEY) {
    try {
      const contents = [
        ...history.slice(-6).map((m) => ({ role: m.role === 'assistant' ? 'model' : 'user', parts: [{ text: String(m.text || '') }] })),
        { role: 'user', parts: [{ text: question }] },
      ];
      const g = await invokeGemini({ sys, contents, temperature: 0.2, json: false });
      return { answer: g.text, mode: 'gemini', model: g.model };
    } catch (err) {
      providerErrors.push(err.message);
    }
  }

  if (process.env.OPENAI_API_KEY) {
    try {
      const model = process.env.OPENAI_MODEL || 'gpt-4o-mini';
      const messages = [
        { role: 'system', content: sys },
        ...history.slice(-6).map((m) => ({ role: m.role === 'assistant' ? 'assistant' : 'user', content: String(m.text || '') })),
        { role: 'user', content: question },
      ];
      const r = await fetch('https://api.openai.com/v1/chat/completions', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${process.env.OPENAI_API_KEY}` },
        body: JSON.stringify({ model, messages, temperature: 0.2 }),
        signal: AbortSignal.timeout(15000),
      });
      if (!r.ok) throw new Error(`OpenAI API ${r.status}`);
      const data = await r.json();
      const text = data.choices?.[0]?.message?.content || '';
      if (text) return { answer: text, mode: 'openai', model };
      throw new Error(`OpenAI API empty response (${model})`);
    } catch (err) {
      providerErrors.push(err.message);
    }
  }

  if (providerErrors.length) throw new Error(providerErrors.join(' | '));
  return { answer: deterministicAnalyst(analytics, question), mode: 'built_in' };
}

async function answerOwnerQuestion(orgId, question, history = [], lang = 'en') {
  const analytics = getOwnerAnalytics(orgId);
  try {
    const res = await callLlm(analytics, question, history, lang);
    return {
      ...res,
      generated_at: analytics.generated_at,
      kpis: analytics.kpis,
      suggested_actions: analytics.suggested_actions,
      suggested_goals: analytics.suggested_goals,
    };
  } catch (e) {
    return {
      answer: deterministicAnalyst(analytics, question),
      mode: 'built_in_fallback',
      warning: e.message,
      generated_at: analytics.generated_at,
      kpis: analytics.kpis,
      suggested_actions: analytics.suggested_actions,
      suggested_goals: analytics.suggested_goals,
    };
  }
}

function executeBusinessAction(req, type) {
  const orgId = req.user.org_id;
  const analytics = getOwnerAnalytics(orgId);

  if (type === 'release_ready_wos') {
    const ready = analytics.ready_planned_wos;
    if (!ready.length) throw bad('No planned work orders with full material availability');
    db.transaction(() => {
      const upd = db.prepare("UPDATE work_orders SET status='released' WHERE id=? AND org_id=? AND status='planned'");
      for (const w of ready) upd.run(w.id, orgId);
      audit(req, 'ai_action', null, 'release_ready_wos', { count: ready.length, numbers: ready.map((w) => w.number) });
    })();
    return { ok: true, summary: `Released ${ready.length} work order(s): ${ready.map((w) => w.number).join(', ')}`, link: '#/wo' };
  }

  if (type === 'draft_po_shortages') {
    const needed = new Map();
    for (const s of analytics.shortage_totals) needed.set(s.component_id, Math.ceil(s.total_short));
    for (const l of analytics.low_stock) {
      const gap = Math.max(1, Math.ceil(Number(l.reorder_point) * 2 - Number(l.on_hand)));
      if (!needed.has(l.id)) needed.set(l.id, gap);
    }
    if (!needed.size) throw bad('No shortages or low-stock items to reorder');
    const out = db.transaction(() => {
      const sup = db.prepare('SELECT id, name FROM suppliers WHERE org_id=? AND active=1 ORDER BY id LIMIT 1').get(orgId);
      if (!sup) throw bad('Add an active supplier first before drafting a PO');
      const seq = nextSeq('purchase_orders', orgId);
      const number = 'PO-' + String(seq).padStart(5, '0');
      const poId = db.prepare("INSERT INTO purchase_orders (org_id,seq,number,supplier_id,status,notes,created_by) VALUES (?,?,?,?,'draft','Auto-drafted from Owner AI Insights',?)")
        .run(orgId, seq, number, sup.id, req.user.id).lastInsertRowid;
      const ins = db.prepare('INSERT INTO po_lines (org_id,po_id,item_id,qty,unit_cost) VALUES (?,?,?,?,?)');
      const lastQ = db.prepare('SELECT unit_cost FROM po_lines WHERE org_id=? AND item_id=? ORDER BY id DESC LIMIT 1');
      for (const [itemId, qty] of needed) {
        const lastCost = lastQ.get(orgId, itemId);
        ins.run(orgId, poId, itemId, qty, lastCost ? Number(lastCost.unit_cost) : 0);
      }
      audit(req, 'ai_action', poId, 'draft_po_shortages', { number, supplier: sup.name, lines: needed.size });
      return { id: poId, number, supplier: sup.name, lines: needed.size };
    })();
    return { ok: true, summary: `Created draft ${out.number} to ${out.supplier} (${out.lines} line(s))`, link: `#/po/${out.id}` };
  }

  if (type === 'escalate_held_lots') {
    const existingItemIds = new Set(analytics.open_ncrs.map((n) => n.item_id).filter(Boolean));
    const targets = analytics.held_lots.filter((l) => !existingItemIds.has(l.item_id));
    if (!targets.length) throw bad('All held lots already have open NCRs');
    const created = db.transaction(() => {
      const nums = [];
      const ins = db.prepare("INSERT INTO ncrs (org_id,seq,number,title,description,severity,item_id,created_by) VALUES (?,?,?,?,?,'major',?,?)");
      for (const l of targets) {
        const seq = nextSeq('ncrs', orgId);
        const number = 'NCR-' + String(seq).padStart(5, '0');
        ins.run(orgId, seq, number, `Quality hold escalation: ${l.sku} lot ${l.lot}`, `AI escalated held lot (${l.balance} ${l.uom}): ${l.hold_reason || 'On hold'}`, l.item_id, req.user.id);
        nums.push(number);
      }
      audit(req, 'ai_action', null, 'escalate_held_lots', { ncrs: nums });
      return nums;
    })();
    return { ok: true, summary: `Opened ${created.length} major NCR(s): ${created.join(', ')}`, link: '#/quality' };
  }

  throw bad('Unknown action type');
}

app.get('/api/insights', auth, ownerOnly, wrap((req) => getOwnerAnalytics(req.user.org_id)));

app.post('/api/insights/chat', auth, ownerOnly, wrap(async (req) => {
  const aiKey = 'ai|' + req.user.id;
  if (limited(aiKey, 30)) throw new HttpError(429, 'Too many AI requests. Please wait a few minutes.');
  recordAttempt(aiKey);
  const q = str(req.body.question, 'Question');
  const history = Array.isArray(req.body.history) ? req.body.history.slice(-10) : [];
  const lang = req.body.lang || req.user.lang || 'en';
  return answerOwnerQuestion(req.user.org_id, q, history, lang);
}));

// ----- AI Bill OCR & Multi-lingual Shop-Floor Voice Entry -----
const ALLOWED_IMAGE_MIMES = new Set(['image/jpeg', 'image/png', 'image/webp']);
const ALLOWED_AUDIO_MIMES = new Set(['audio/webm', 'audio/mp4', 'audio/ogg', 'audio/mpeg', 'audio/wav', 'audio/aac']);

function matchOrgItem(items, idCandidate, skuOrName) {
  const byId = idCandidate ? items.find((i) => i.id === Number(idCandidate)) : null;
  if (byId) return byId;
  const q = String(skuOrName || '').trim().toLowerCase();
  if (!q) return null;
  return items.find((i) => i.sku.toLowerCase() === q)
    || items.find((i) => i.name.toLowerCase() === q)
    || items.find((i) => q.includes(i.sku.toLowerCase()) || i.name.toLowerCase().includes(q) || q.includes(i.name.toLowerCase()))
    || null;
}

function matchOrgSupplier(suppliers, idCandidate, nameCandidate) {
  const byId = idCandidate ? suppliers.find((s) => s.id === Number(idCandidate)) : null;
  if (byId) return byId;
  const q = String(nameCandidate || '').trim().toLowerCase();
  if (!q) return null;
  return suppliers.find((s) => s.name.toLowerCase() === q)
    || suppliers.find((s) => q.includes(s.name.toLowerCase()) || s.name.toLowerCase().includes(q))
    || null;
}

function matchOrgWo(wos, idCandidate, woNumberCandidate) {
  const byId = idCandidate ? wos.find((w) => w.id === Number(idCandidate)) : null;
  if (byId) return byId;
  const raw = String(woNumberCandidate || '').trim().toLowerCase();
  if (!raw) return null;
  const exact = wos.find((w) => w.number.toLowerCase() === raw);
  if (exact) return exact;
  const numDigits = raw.replace(/\D+/g, '');
  if (numDigits) {
    const padded = 'wo-' + numDigits.padStart(5, '0');
    return wos.find((w) => w.number.toLowerCase() === padded) || null;
  }
  return null;
}

function deterministicVoiceParse(transcript, { items, wos, context }) {
  const text = String(transcript || '').trim();
  const q = text.toLowerCase();
  const matchedWo = (() => {
    const m = q.match(/\bwo[-\s#]*0*(\d+)\b/i) || q.match(/(?:work order|वर्क\s*ऑर्डर)\s*#?\s*0*(\d+)/i);
    if (m) return matchOrgWo(wos, null, m[1]);
    return null;
  })();
  const matchedItem = items.find((i) => q.includes(i.sku.toLowerCase()))
    || items.find((i) => q.includes(i.name.toLowerCase()))
    || null;
  const lotMatch = text.match(/\b(?:lot|batch|लॉट)\s*[:#-]?\s*([A-Za-z0-9._-]+)/i);
  const lot = lotMatch ? lotMatch[1] : null;
  const nums = [...text.matchAll(/\b\d+(?:\.\d+)?\b/g)].map((m) => Number(m[0]));

  if (context === 'inspection' || /\b(inspect|inspection|quality|pass|fail|ncr|निरीक्षण|पास|फेल)\b/i.test(q)) {
    const result = /\b(fail|failed|reject|defect|फेल)\b/i.test(q) ? 'fail' : 'pass';
    const inspType = /\b(incoming|आवक)\b/i.test(q) ? 'incoming' : /\b(final|अंतिम)\b/i.test(q) ? 'final' : 'in_process';
    const createNcr = /\b(ncr|open ncr)\b/i.test(q) && result === 'fail';
    const measMatch = text.match(/\b(\d+(?:\.\d+)?\s*(?:mm|cm|kg|g|lm|v|w|bar|psi))\b/i);
    return {
      intent: 'inspection',
      wo_id: matchedWo ? matchedWo.id : null,
      wo_number: matchedWo ? matchedWo.number : null,
      item_id: matchedItem ? matchedItem.id : (matchedWo ? matchedWo.item_id : null),
      sku: matchedItem ? matchedItem.sku : (matchedWo ? matchedWo.sku : null),
      insp_type: inspType,
      lot,
      result,
      measurements: measMatch ? measMatch[1] : null,
      notes: text,
      create_ncr: createNcr,
      transcript: text,
      summary: `${inspType} inspection ${result.toUpperCase()}${matchedItem ? ` on ${matchedItem.sku}` : ''}${lot ? ` lot ${lot}` : ''}`,
    };
  }

  if (context === 'wo_complete' || matchedWo || /\b(complete|completed|finished|good|scrap|start|release|पूरा|स्क्रैप|शुरू)\b/i.test(q)) {
    if (/\bstart\b/i.test(q) && !/\b(good|scrap|produc|complete)\b/i.test(q)) {
      return {
        intent: 'start_wo',
        wo_id: matchedWo ? matchedWo.id : null,
        wo_number: matchedWo ? matchedWo.number : null,
        transcript: text,
        summary: matchedWo ? `Start ${matchedWo.number}` : 'Start work order',
      };
    }
    if (/\bcreate\b/i.test(q) && matchedItem) {
      const qty = nums.find((n) => n > 0) || 1;
      return {
        intent: 'create_wo',
        item_id: matchedItem.id,
        sku: matchedItem.sku,
        qty,
        transcript: text,
        summary: `Create work order for ${qty} ${matchedItem.sku}`,
      };
    }
    const goodMatch = text.match(/(\d+(?:\.\d+)?)\s*(?:good|ok|pcs|units?|produced|सही|अच्छे)/i);
    const scrapMatch = text.match(/(\d+(?:\.\d+)?)\s*(?:scrap|bad|reject|defects?|स्क्रैप|खराब)/i);
    const producedQty = goodMatch ? Number(goodMatch[1]) : (nums.length && !matchedWo ? nums[0] : (nums.length > 1 ? nums[1] : (nums[0] || 0)));
    const scrapQty = scrapMatch ? Number(scrapMatch[1]) : 0;
    return {
      intent: 'complete_wo',
      wo_id: matchedWo ? matchedWo.id : null,
      wo_number: matchedWo ? matchedWo.number : null,
      item_id: matchedItem ? matchedItem.id : (matchedWo ? matchedWo.item_id : null),
      sku: matchedItem ? matchedItem.sku : (matchedWo ? matchedWo.sku : null),
      produced_qty: producedQty,
      scrap_qty: scrapQty,
      lot,
      transcript: text,
      summary: `Complete${matchedWo ? ` ${matchedWo.number}` : ''}: ${producedQty} good, ${scrapQty} scrap${lot ? ` · lot ${lot}` : ''}`,
    };
  }

  if (context === 'stock_movement' || matchedItem || /\b(receive|received|issue|issued|adjust|stock|receipt|प्राप्त|जारी)\b/i.test(q)) {
    const movType = /\b(issue|issued|take|consume|आउट)\b/i.test(q) ? 'issue'
      : /\b(adjust|adjustment)\b/i.test(q) ? 'adjust' : 'receipt';
    const qty = nums.find((n) => n > 0) || 1;
    return {
      intent: 'stock_movement',
      movement_type: movType,
      item_id: matchedItem ? matchedItem.id : null,
      sku: matchedItem ? matchedItem.sku : null,
      qty,
      lot,
      note: text,
      transcript: text,
      summary: `Stock ${movType}: ${qty}${matchedItem ? ` ${matchedItem.sku}` : ''}${lot ? ` · lot ${lot}` : ''}`,
    };
  }

  return { intent: 'unknown', transcript: text, summary: 'Could not determine a structured shop-floor action.' };
}

app.post('/api/ai/scan-bill', auth, role('planner', 'operator'), wrap(async (req) => {
  const aiKey = 'aiocr|' + req.user.id;
  if (limited(aiKey, 30)) throw new HttpError(429, 'Too many AI requests. Please wait a few minutes.');
  recordAttempt(aiKey);

  if (!process.env.GEMINI_API_KEY) {
    throw new HttpError(503, 'Gemini AI key (GEMINI_API_KEY) is not configured for bill photo scanning.');
  }
  const rawImg = str(req.body.image_base64, 'Bill image');
  const m = rawImg.match(/^data:([^;]+);base64,(.*)$/s);
  const mimeType = String(req.body.mime_type || (m && m[1]) || 'image/jpeg').trim().toLowerCase();
  if (!ALLOWED_IMAGE_MIMES.has(mimeType)) throw bad('Unsupported image type (use JPEG, PNG, or WebP)');
  const base64Data = (m ? m[2] : rawImg).replace(/\s+/g, '');
  if (base64Data.length > 7 * 1024 * 1024) throw bad('Bill image is too large (max ~5 MB)');

  const o = req.user.org_id;
  const items = db.prepare('SELECT id, sku, name, uom FROM items WHERE org_id=? AND active=1 ORDER BY sku LIMIT 200').all(o);
  const suppliers = db.prepare('SELECT id, name, code FROM suppliers WHERE org_id=? AND active=1 ORDER BY name LIMIT 100').all(o);

  const sys = [
    'You are an OCR & procurement extraction AI for MES-Lite.',
    'Extract supplier invoice / purchase bill details from the provided image and return STRICT JSON ONLY.',
    'Match each line item to the closest SKU/item from KNOWN_ITEMS if one clearly matches, otherwise leave matched_item_id null.',
    'Match supplier to KNOWN_SUPPLIERS if clearly matching, otherwise leave matched_supplier_id null.',
    'Return JSON schema: {"supplier_name":string|null,"matched_supplier_id":number|null,"bill_number":string|null,"bill_date":"YYYY-MM-DD"|null,"notes":string|null,"lines":[{"raw_name":string,"matched_item_id":number|null,"matched_sku":string|null,"qty":number,"uom":string|null,"unit_cost":number,"lot":string|null}]}.',
    `KNOWN_SUPPLIERS: ${JSON.stringify(suppliers)}`,
    `KNOWN_ITEMS: ${JSON.stringify(items)}`,
  ].join('\n');

  const parts = [
    { text: 'Read this supplier invoice / delivery challan photo and extract supplier, bill number, date, and all line items with qty, unit price/cost, and lot/batch if shown.' },
    { inlineData: { mimeType, data: base64Data } },
  ];
  let g;
  try {
    g = await invokeGemini({ sys, contents: [{ role: 'user', parts }], temperature: 0.1, json: true });
  } catch (err) {
    throw new HttpError(502, `Bill scanning failed: ${err.message}`);
  }

  const raw = g.data || {};
  const sup = matchOrgSupplier(suppliers, raw.matched_supplier_id, raw.supplier_name);
  const rawLines = Array.isArray(raw.lines) ? raw.lines : [];
  const lines = rawLines.map((l) => {
    const it = matchOrgItem(items, l.matched_item_id, l.matched_sku || l.raw_name);
    const qty = Number(l.qty);
    const cost = Number(l.unit_cost);
    return {
      raw_name: String(l.raw_name || (it ? it.name : 'Unknown item')).trim(),
      item_id: it ? it.id : null,
      sku: it ? it.sku : null,
      item_name: it ? it.name : null,
      uom: it ? it.uom : (l.uom ? String(l.uom) : 'pcs'),
      qty: Number.isFinite(qty) && qty > 0 ? qty : 1,
      unit_cost: Number.isFinite(cost) && cost >= 0 ? cost : 0,
      lot: l.lot ? String(l.lot).trim() : null,
    };
  });

  audit(req, 'ai_scan_bill', null, 'scan', { supplier: sup ? sup.name : raw.supplier_name, lines: lines.length, model: g.model });
  return {
    ok: true,
    mode: 'gemini',
    model: g.model,
    bill: {
      supplier_id: sup ? sup.id : null,
      supplier_name: sup ? sup.name : (raw.supplier_name ? String(raw.supplier_name).trim() : ''),
      bill_number: raw.bill_number ? String(raw.bill_number).trim() : '',
      bill_date: raw.bill_date && /^\d{4}-\d{2}-\d{2}$/.test(String(raw.bill_date)) ? String(raw.bill_date) : '',
      notes: raw.notes ? String(raw.notes).trim() : '',
      lines,
    },
  };
}));

app.post('/api/ai/voice-parse', auth, wrap(async (req) => {
  const aiKey = 'aivoice|' + req.user.id;
  if (limited(aiKey, 45)) throw new HttpError(429, 'Too many AI voice requests. Please wait a few minutes.');
  recordAttempt(aiKey);

  const transcript = String(req.body.transcript || '').trim();
  const rawAudio = req.body.audio_base64 ? String(req.body.audio_base64) : '';
  const audioMatch = rawAudio.match(/^data:([^;]+);base64,(.*)$/s);
  const audioMime = String(req.body.audio_mime || (audioMatch && audioMatch[1]) || 'audio/webm').split(';')[0].trim().toLowerCase();
  const audioData = (audioMatch ? audioMatch[2] : rawAudio).replace(/\s+/g, '');
  if (!transcript && !audioData) throw bad('Speak a command or enter voice text');
  if (audioData) {
    if (!ALLOWED_AUDIO_MIMES.has(audioMime)) throw bad('Unsupported audio format');
    if (audioData.length > 6 * 1024 * 1024) throw bad('Audio clip is too large');
  }

  const context = String(req.body.context || 'general').trim();
  const lang = LANGS.includes(req.body.lang) ? req.body.lang : (req.user.lang || 'en');
  const langName = INSIGHTS_LANG_NAMES[lang] || 'English';
  const o = req.user.org_id;
  const items = db.prepare('SELECT id, sku, name, uom, type FROM items WHERE org_id=? AND active=1 ORDER BY sku LIMIT 200').all(o);
  const wos = db.prepare(`SELECT w.id, w.number, w.item_id, w.status, w.qty, w.lot, i.sku, i.name AS item_name
    FROM work_orders w JOIN items i ON i.id=w.item_id WHERE w.org_id=? AND w.status IN ('planned','released','in_progress') ORDER BY w.id DESC LIMIT 60`).all(o);

  if (process.env.GEMINI_API_KEY) {
    try {
      const sys = [
        `You parse shop-floor spoken voice commands (spoken in ${langName} or English/mixed Hinglish) into structured JSON for MES-Lite.`,
        `UI Context: ${context}. Optional active work order ID: ${req.body.wo_id || 'none'}.`,
        'Return STRICT JSON ONLY matching this schema:',
        '{"transcript":string,"intent":"complete_wo"|"start_wo"|"release_wo"|"create_wo"|"stock_movement"|"inspection"|"unknown","wo_id":number|null,"wo_number":string|null,"item_id":number|null,"sku":string|null,"produced_qty":number|null,"scrap_qty":number|null,"qty":number|null,"lot":string|null,"movement_type":"receipt"|"issue"|"adjust"|null,"insp_type":"incoming"|"in_process"|"final"|null,"result":"pass"|"fail"|null,"measurements":string|null,"notes":string|null,"create_ncr":boolean|null,"due_date":"YYYY-MM-DD"|null,"summary":string}',
        'Match SKUs/items against KNOWN_ITEMS and WOs against OPEN_WOS whenever possible.',
        `OPEN_WOS: ${JSON.stringify(wos)}`,
        `KNOWN_ITEMS: ${JSON.stringify(items)}`,
      ].join('\n');
      const parts = audioData
        ? [{ text: 'Transcribe this factory shop-floor audio and extract the structured intent JSON.' }, { inlineData: { mimeType: audioMime, data: audioData } }]
        : [{ text: `Spoken transcript (${langName}): ${transcript}` }];
      const g = await invokeGemini({ sys, contents: [{ role: 'user', parts }], temperature: 0.1, json: true });
      const raw = g.data || {};
      const wo = matchOrgWo(wos, raw.wo_id || req.body.wo_id, raw.wo_number);
      const it = matchOrgItem(items, raw.item_id, raw.sku) || (wo ? items.find((x) => x.id === wo.item_id) : null);
      const parsed = {
        intent: ['complete_wo', 'start_wo', 'release_wo', 'create_wo', 'stock_movement', 'inspection'].includes(raw.intent) ? raw.intent : 'unknown',
        wo_id: wo ? wo.id : null,
        wo_number: wo ? wo.number : (raw.wo_number ? String(raw.wo_number) : null),
        item_id: it ? it.id : null,
        sku: it ? it.sku : (raw.sku ? String(raw.sku) : null),
        produced_qty: raw.produced_qty != null && Number.isFinite(Number(raw.produced_qty)) ? Math.max(0, Number(raw.produced_qty)) : null,
        scrap_qty: raw.scrap_qty != null && Number.isFinite(Number(raw.scrap_qty)) ? Math.max(0, Number(raw.scrap_qty)) : 0,
        qty: raw.qty != null && Number.isFinite(Number(raw.qty)) && Number(raw.qty) > 0 ? Number(raw.qty) : null,
        lot: raw.lot ? String(raw.lot).trim() : null,
        movement_type: ['receipt', 'issue', 'adjust'].includes(raw.movement_type) ? raw.movement_type : 'receipt',
        insp_type: ['incoming', 'in_process', 'final'].includes(raw.insp_type) ? raw.insp_type : 'in_process',
        result: ['pass', 'fail'].includes(raw.result) ? raw.result : 'pass',
        measurements: raw.measurements ? String(raw.measurements).trim() : null,
        notes: raw.notes ? String(raw.notes).trim() : null,
        create_ncr: Boolean(raw.create_ncr),
        due_date: raw.due_date && /^\d{4}-\d{2}-\d{2}$/.test(String(raw.due_date)) ? String(raw.due_date) : null,
        transcript: raw.transcript ? String(raw.transcript).trim() : transcript,
        summary: raw.summary ? String(raw.summary).trim() : '',
      };
      return { ok: true, mode: 'gemini', model: g.model, parsed };
    } catch (err) {
      if (!transcript) throw new HttpError(502, `Audio transcription failed: ${err.message}`);
      const fallback = deterministicVoiceParse(transcript, { items, wos, context });
      return { ok: true, mode: 'built_in_fallback', warning: err.message, parsed: fallback };
    }
  }

  if (!transcript) {
    throw new HttpError(503, 'Gemini AI key (GEMINI_API_KEY) is required for audio transcription.');
  }
  return { ok: true, mode: 'built_in', parsed: deterministicVoiceParse(transcript, { items, wos, context }) };
}));

app.post('/api/insights/goals', auth, ownerOnly, wrap((req) => {
  const metric = String(req.body.metric || '').trim();
  const spec = GOAL_METRICS[metric];
  if (!spec) throw bad('Invalid goal metric');
  const val = Number(req.body.target_value);
  if (!Number.isFinite(val) || val < 0) throw bad('Target value must be 0 or more');
  const title = str(req.body.title, 'Title', false) || `${spec.label}: ${val} ${spec.unit}`;
  db.prepare(`INSERT INTO company_goals (org_id,metric,title,target_value,unit,created_by) VALUES (?,?,?,?,?,?)
    ON CONFLICT(org_id, metric) DO UPDATE SET title=excluded.title, target_value=excluded.target_value, unit=excluded.unit`)
    .run(req.user.org_id, metric, title, val, spec.unit, req.user.id);
  audit(req, 'goal', null, 'upsert', { metric, target_value: val });
  return { ok: true };
}));

app.delete('/api/insights/goals/:id', auth, ownerOnly, wrap((req) => {
  const id = Number(req.params.id);
  const info = db.prepare('DELETE FROM company_goals WHERE id=? AND org_id=?').run(id, req.user.org_id);
  if (!info.changes) throw new HttpError(404, 'Goal not found');
  audit(req, 'goal', id, 'delete');
  return { ok: true };
}));

app.post('/api/insights/act', auth, ownerOnly, wrap((req) => {
  const type = String(req.body.type || '').trim();
  return executeBusinessAction(req, type);
}));

// ----- audit log (admin) -----
app.get('/api/audit', auth, role(), wrap((req) => {
  const params = [req.user.org_id]; let where = 'a.org_id=?';
  const q = likeParam(req.query.q);
  if (q) { where += " AND (a.entity LIKE ? ESCAPE '\\' OR a.action LIKE ? ESCAPE '\\' OR COALESCE(a.detail,'') LIKE ? ESCAPE '\\' OR COALESCE(u.name,'') LIKE ? ESCAPE '\\')"; params.push(q, q, q, q); }
  const { limit, offset } = paginate(req, 200, 500);
  params.push(limit, offset);
  return db.prepare(`SELECT a.*, u.name AS user_name FROM audit_log a LEFT JOIN users u ON u.id=a.user_id
    WHERE ${where} ORDER BY a.id DESC LIMIT ? OFFSET ?`).all(...params);
}));

// ----- CSV import / export -----
// Parses CSV text into an array of records (arrays of cells). Handles quotes, "" escapes, embedded newlines,
// CRLF, a UTF-8 BOM, and semicolon-separated files (Excel in some locales). Blank records are kept so row numbers match a spreadsheet.
function parseCsv(text) {
  text = String(text || '').replace(/^﻿/, '');
  const first = text.split(/\r?\n/, 1)[0] || '';
  const delim = first.includes(',') ? ',' : (first.includes(';') ? ';' : ',');
  const rows = []; let row = [], cell = '', q = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (q) {
      if (c === '"') { if (text[i + 1] === '"') { cell += '"'; i++; } else q = false; } else cell += c;
    } else if (c === '"' && cell === '') q = true;
    else if (c === delim) { row.push(cell); cell = ''; }
    else if (c === '\n' || c === '\r') { if (c === '\r' && text[i + 1] === '\n') i++; row.push(cell); rows.push(row); row = []; cell = ''; }
    else cell += c;
  }
  if (q) throw bad('The CSV has an unclosed quote');
  if (cell !== '' || row.length) { row.push(cell); rows.push(row); }
  return rows;
}

const MAX_IMPORT_ROWS = 5000;
function readTable(csv, spec) {
  if (typeof csv !== 'string' || !csv.trim()) throw bad('The CSV is empty');
  const all = parseCsv(csv);
  if (all.length < 2) throw bad('The CSV needs a header row and at least one data row');
  if (all.length - 1 > MAX_IMPORT_ROWS) throw bad(`Too many rows: import up to ${MAX_IMPORT_ROWS} rows at a time`);
  const head = all[0].map((h) => h.trim().toLowerCase().replace(/[\s-]+/g, '_'));
  const named = head.filter(Boolean), allowed = [...spec.required, ...spec.optional];
  const unknown = named.filter((h) => !allowed.includes(h));
  if (unknown.length) throw bad(`Unknown column(s): ${unknown.join(', ')}. Allowed columns: ${allowed.join(', ')}`);
  const missing = spec.required.filter((c) => !head.includes(c));
  if (missing.length) throw bad(`Missing column(s): ${missing.join(', ')}`);
  if (new Set(named).size !== named.length) throw bad('The header has a duplicate column name');
  const recs = [];
  all.slice(1).forEach((cells, idx) => {
    if (cells.every((c) => c.trim() === '')) return;           // skip blank lines
    const v = {}; head.forEach((h, i) => { if (h) v[h] = (cells[i] ?? '').trim(); });
    recs.push({ row: idx + 2, v });                            // row 1 is the header, like a spreadsheet
  });
  if (!recs.length) throw bad('No data rows found');
  return recs;
}

// each importer validates every row first (collecting errors) and returns an apply() that writes everything
const rowErr = (errors, row, e) => { if (e instanceof HttpError) errors.push({ row, message: e.message }); else throw e; };
const TYPE_ALIASES = { 'raw material': 'raw', 'finished good': 'finished', 'finished goods': 'finished', fg: 'finished' };

function importItems(req, recs) {
  const o = req.user.org_id, errors = [], seen = new Set(), plan = [];
  const existing = new Map(db.prepare('SELECT * FROM items WHERE org_id=?').all(o).map((r) => [r.sku, r]));
  for (const { row, v } of recs) {
    try {
      const sku = str(v.sku, 'sku');
      if (seen.has(sku)) throw bad(`SKU ${sku} appears more than once in the file`);
      seen.add(sku);
      const ex = existing.get(sku);
      const body = { ...(ex || {}), sku, name: v.name || (ex && ex.name) };   // blank cells keep the current value when updating
      if (v.uom) body.uom = v.uom;
      if (v.type) { const t = v.type.toLowerCase(); body.type = TYPE_ALIASES[t] || t; }
      if (v.reorder_point) body.reorder_point = v.reorder_point;
      let active = ex ? ex.active : 1;
      if (v.active) {
        const a = v.active.toLowerCase();
        if (['1', 'true', 'yes', 'y'].includes(a)) active = 1; else if (['0', 'false', 'no', 'n'].includes(a)) active = 0;
        else throw bad('active must be yes/no or 1/0');
      }
      plan.push({ ex, f: itemFields(body), active });
    } catch (e) { rowErr(errors, row, e); }
  }
  return {
    errors, summary: { to_create: plan.filter((p) => !p.ex).length, to_update: plan.filter((p) => p.ex).length },
    apply: () => {
      const ins = db.prepare('INSERT INTO items (org_id,sku,name,uom,type,reorder_point,active) VALUES (?,?,?,?,?,?,?)');
      const upd = db.prepare('UPDATE items SET name=?,uom=?,type=?,reorder_point=?,active=? WHERE id=? AND org_id=?');
      for (const { ex, f, active } of plan) {
        if (ex) upd.run(f.name, f.uom, f.type, f.reorder_point, active, ex.id, o);
        else ins.run(o, f.sku, f.name, f.uom, f.type, f.reorder_point, active);
      }
    },
  };
}

function importBom(req, recs) {
  const o = req.user.org_id, errors = [], parents = new Map();
  const ids = new Map(db.prepare('SELECT id, sku FROM items WHERE org_id=?').all(o).map((r) => [r.sku, r.id]));
  for (const { row, v } of recs) {
    try {
      const p = str(v.parent_sku, 'parent_sku'), c = str(v.component_sku, 'component_sku');
      if (!ids.has(p)) throw bad(`Unknown parent SKU ${p}. Import the items first`);
      if (!ids.has(c)) throw bad(`Unknown component SKU ${c}. Import the items first`);
      if (p === c) throw bad('An item cannot be a component of itself');
      const qty = posNum(v.qty, 'qty');
      if (!parents.has(p)) parents.set(p, new Map());
      if (parents.get(p).has(c)) throw bad(`Component ${c} appears more than once for ${p}`);
      parents.get(p).set(c, { qty, row });
    } catch (e) { rowErr(errors, row, e); }
  }
  const overrides = new Map([...parents.keys()].map((p) => [ids.get(p), []]));
  const adj = buildBomGraph(o, overrides);
  for (const [p, comps] of parents) {
    const pid = ids.get(p);
    for (const [c, { row }] of comps) {
      const cid = ids.get(c);
      if (bomReaches(adj, cid, pid)) errors.push({ row, message: `Circular BOM reference involving ${p} and ${c}` });
      else adj.get(pid).push(cid);
    }
  }
  errors.sort((a, b) => a.row - b.row);
  return {
    errors, summary: { items_with_bom: parents.size, bom_lines: [...parents.values()].reduce((s, m) => s + m.size, 0) },
    apply: () => {   // a parent's BOM in the file replaces its current BOM
      const del = db.prepare('DELETE FROM bom_lines WHERE org_id=? AND parent_id=?');
      const ins = db.prepare('INSERT INTO bom_lines (org_id,parent_id,component_id,qty) VALUES (?,?,?,?)');
      for (const [p, comps] of parents) {
        del.run(o, ids.get(p));
        for (const [c, { qty }] of comps) ins.run(o, ids.get(p), ids.get(c), qty);
      }
    },
  };
}

function importStock(req, recs) {
  const o = req.user.org_id, errors = [], plan = [];
  const ids = new Map(db.prepare('SELECT id, sku FROM items WHERE org_id=?').all(o).map((r) => [r.sku, r.id]));
  for (const { row, v } of recs) {
    try {
      const sku = str(v.sku, 'sku');
      if (!ids.has(sku)) throw bad(`Unknown SKU ${sku}. Import the items first`);
      plan.push({ item_id: ids.get(sku), qty: posNum(v.qty, 'qty'), lot: v.lot || null, note: v.note || 'Opening stock (CSV import)' });
    } catch (e) { rowErr(errors, row, e); }
  }
  return {
    errors, summary: { receipts_to_record: plan.length },
    apply: () => {
      const ins = db.prepare("INSERT INTO stock_movements (org_id,item_id,type,qty,lot,note,user_id) VALUES (?,?,'receipt',?,?,?,?)");
      for (const p of plan) ins.run(o, p.item_id, p.qty, p.lot, p.note, req.user.id);
    },
  };
}

const IMPORTS = {
  items: { required: ['sku', 'name'], optional: ['uom', 'type', 'reorder_point', 'active'], run: importItems },
  bom: { required: ['parent_sku', 'component_sku', 'qty'], optional: [], run: importBom },
  stock: { required: ['sku', 'qty'], optional: ['lot', 'note'], run: importStock },
};

// POST { csv, commit }: without commit it only validates (preview). Any error means nothing is written.
app.post('/api/import/:kind', auth, role('planner'), wrap((req) => {
  const spec = IMPORTS[req.params.kind];
  if (!spec) throw new HttpError(404, 'Unknown import type');
  const commit = req.body.commit === true;
  const recs = readTable(req.body.csv, spec);
  const r = db.transaction(() => { const p = spec.run(req, recs); if (commit && !p.errors.length) p.apply(); return p; })();
  const committed = commit && !r.errors.length;
  if (committed) audit(req, 'import', null, req.params.kind, { rows: recs.length, ...r.summary });
  return { kind: req.params.kind, rows: recs.length, committed, summary: r.summary, error_count: r.errors.length, errors: r.errors.slice(0, 100) };
}));

// Cells that start with = + - @ are prefixed with ' so spreadsheets do not run them as formulas (text only, never numbers).
const csvCell = (v) => {
  if (v == null) return '';
  let s = String(v);
  if (typeof v === 'string' && /^[=+\-@\t\r]/.test(s)) s = "'" + s;
  return /[",\r\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
};
const toCsv = (cols, rows) => [cols.join(','), ...rows.map((r) => cols.map((c) => csvCell(r[c])).join(','))].join('\r\n') + '\r\n';

const EXPORTS = {
  items: { cols: ['sku', 'name', 'uom', 'type', 'reorder_point', 'active'],
    sql: 'SELECT sku,name,uom,type,reorder_point,active FROM items WHERE org_id=? ORDER BY sku' },
  bom: { cols: ['parent_sku', 'component_sku', 'qty'],
    sql: `SELECT p.sku AS parent_sku, c.sku AS component_sku, b.qty FROM bom_lines b JOIN items p ON p.id=b.parent_id
      JOIN items c ON c.id=b.component_id WHERE b.org_id=? ORDER BY p.sku, c.sku` },
  stock: { cols: ['sku', 'name', 'uom', 'lot', 'balance', 'quality_status'],
    sql: `SELECT i.sku, i.name, i.uom, m.lot, SUM(m.qty) AS balance,
      CASE WHEN m.lot IS NULL THEN '' ELSE COALESCE(q.status,'pending_inspection') END AS quality_status
      FROM stock_movements m JOIN items i ON i.id=m.item_id
      LEFT JOIN lot_quality q ON q.org_id=m.org_id AND q.item_id=m.item_id AND q.lot=m.lot
      WHERE m.org_id=? GROUP BY m.item_id, m.lot HAVING ABS(SUM(m.qty)) > 1e-9 ORDER BY i.sku, m.lot` },
  movements: { cols: ['created_at', 'sku', 'type', 'qty', 'lot', 'note', 'work_order', 'user'],
    sql: `SELECT m.created_at, i.sku, m.type, m.qty, m.lot, m.note, w.number AS work_order, u.name AS user
      FROM stock_movements m JOIN items i ON i.id=m.item_id LEFT JOIN work_orders w ON w.id=m.wo_id
      LEFT JOIN users u ON u.id=m.user_id WHERE m.org_id=? ORDER BY m.id LIMIT 50000` },
  'work-orders': { cols: ['number', 'sku', 'item_name', 'qty', 'status', 'due_date', 'produced_qty', 'scrap_qty', 'lot', 'created_at', 'started_at', 'completed_at'],
    sql: `SELECT w.number, i.sku, i.name AS item_name, w.qty, w.status, w.due_date, w.produced_qty, w.scrap_qty, w.lot,
      w.created_at, w.started_at, w.completed_at FROM work_orders w JOIN items i ON i.id=w.item_id WHERE w.org_id=? ORDER BY w.id LIMIT 50000` },
  inspections: { cols: ['created_at', 'type', 'sku', 'work_order', 'lot', 'result', 'measurements', 'notes', 'inspector'],
    sql: `SELECT n.created_at, n.type, i.sku, w.number AS work_order, n.lot, n.result, n.measurements, n.notes, u.name AS inspector
      FROM inspections n LEFT JOIN items i ON i.id=n.item_id LEFT JOIN work_orders w ON w.id=n.wo_id
      LEFT JOIN users u ON u.id=n.inspector_id WHERE n.org_id=? ORDER BY n.id LIMIT 50000` },
  ncrs: { cols: ['number', 'title', 'severity', 'status', 'sku', 'work_order', 'description', 'corrective_action', 'created_at', 'closed_at'],
    sql: `SELECT n.number, n.title, n.severity, n.status, i.sku, w.number AS work_order, n.description, n.corrective_action, n.created_at, n.closed_at
      FROM ncrs n LEFT JOIN items i ON i.id=n.item_id LEFT JOIN work_orders w ON w.id=n.wo_id WHERE n.org_id=? ORDER BY n.id LIMIT 50000` },
  audit: { admin: true, cols: ['created_at', 'user', 'entity', 'entity_id', 'action', 'detail'],
    sql: `SELECT a.created_at, u.name AS user, a.entity, a.entity_id, a.action, a.detail FROM audit_log a
      LEFT JOIN users u ON u.id=a.user_id WHERE a.org_id=? ORDER BY a.id LIMIT 50000` },
};

app.get('/api/export/:kind', auth, wrap((req, res) => {
  const spec = EXPORTS[req.params.kind];
  if (!spec) throw new HttpError(404, 'Unknown export');
  if (spec.admin && !['owner', 'admin'].includes(req.user.role)) throw new HttpError(403, 'Not allowed for your role');
  const rows = db.prepare(spec.sql).all(req.user.org_id);
  res.set({ 'Content-Type': 'text/csv; charset=utf-8',
    'Content-Disposition': `attachment; filename="${req.params.kind}-${new Date().toISOString().slice(0, 10)}.csv"` });
  res.send('﻿' + toCsv(spec.cols, rows));   // BOM so Excel opens it as UTF-8
}));

// ----- SQLite WAL backups (server-side & operator-only) -----
let backupSeq = 0;
function listBackups() {
  if (!fs.existsSync(BACKUP_DIR)) return [];
  return fs.readdirSync(BACKUP_DIR)
    .filter((f) => /^mes-backup-[a-zA-Z0-9._-]+\.db$/.test(f))
    .map((name) => {
      const st = fs.statSync(path.join(BACKUP_DIR, name));
      return { name, size: st.size, created_at: st.mtime.toISOString() };
    })
    .sort((a, b) => b.name.localeCompare(a.name));
}

function createBackup() {
  fs.mkdirSync(BACKUP_DIR, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const name = `mes-backup-${stamp}-${++backupSeq}.db`;
  const dest = path.join(BACKUP_DIR, name);
  // VACUUM INTO snapshots the consistent DB state including uncommitted WAL pages into a standalone file
  db.prepare('VACUUM INTO ?').run(dest);
  const all = listBackups();
  for (const old of all.slice(BACKUP_KEEP)) fs.unlinkSync(path.join(BACKUP_DIR, old.name));
  const st = fs.statSync(dest);
  return { name, path: dest, size: st.size, created_at: st.mtime.toISOString() };
}

const opsAuth = (req, res, next) => {
  const expected = process.env.BACKUP_ADMIN_KEY;
  if (!expected) return res.status(404).json({ error: 'Not found' });
  const got = String(req.headers['x-backup-key'] || '');
  const a = Buffer.from(got), b = Buffer.from(expected);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return res.status(403).json({ error: 'Forbidden' });
  next();
};

app.get('/api/ops/backups', opsAuth, wrap(() => listBackups()));
app.post('/api/ops/backups', opsAuth, wrap(() => createBackup()));
app.get('/api/ops/backups/:name', opsAuth, (req, res, next) => {
  try {
    const name = String(req.params.name || '');
    if (!/^mes-backup-[a-zA-Z0-9._-]+\.db$/.test(name)) throw new HttpError(400, 'Invalid backup name');
    const full = path.resolve(BACKUP_DIR, name);
    if (!full.startsWith(path.resolve(BACKUP_DIR) + path.sep) || !fs.existsSync(full)) throw new HttpError(404, 'Backup not found');
    res.download(full, name);
  } catch (e) { next(e); }
});

// ----- errors -----
app.use('/api', (req, res) => res.status(404).json({ error: 'Not found' }));
app.use((err, req, res, next) => {
  if (err instanceof HttpError) return res.status(err.status).json({ error: err.message });
  if (err.type === 'entity.parse.failed') return res.status(400).json({ error: 'Invalid JSON' });
  console.error(err); res.status(500).json({ error: 'Server error' });
});

if (require.main === module) {
  if (process.argv.includes('--backup')) {
    const b = createBackup();
    console.log(`Backup written: ${b.path} (${b.size} bytes)`);
    process.exit(0);
  }
  const mins = Number(process.env.BACKUP_INTERVAL_MIN || 0);
  if (mins > 0) setInterval(() => { try { createBackup(); } catch (e) { console.error('Scheduled backup failed:', e); } }, mins * 60000).unref();
  app.listen(PORT, () => console.log(`MES-Lite running on http://localhost:${PORT}`));
}
app.createBackup = createBackup;
module.exports = app;
