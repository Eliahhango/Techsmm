const express = require('express');
const cors = require('cors');
const Database = require('better-sqlite3');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const fetch = require('node-fetch');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const cookieParser = require('cookie-parser');

const app = express();
const PORT = Number(process.env.PORT) || 4000;
const JWT_SECRET = process.env.JWT_SECRET || crypto.randomBytes(32).toString('hex');
if (!process.env.JWT_SECRET) {
  if (process.env.NODE_ENV === 'production') {
    console.error('FATAL: JWT_SECRET must be set in production.');
    process.exit(1);
  }
  console.warn('JWT_SECRET is not configured; tokens will reset when the server restarts.');
}
const RESET_DELIVERY_URL = process.env.RESET_DELIVERY_URL || '';
const ALLOW_REGISTRATION = process.env.ALLOW_REGISTRATION !== 'false';
const TECHSMM_API = process.env.TECHSMM_API_URL || 'https://my.techsmm.com/api/v2';
const TECHSMM_KEY = process.env.TECHSMM_API_KEY || '';
if (!TECHSMM_KEY) console.warn('TECHSMM_API_KEY is not configured; provider requests will fail safely.');

const DEFAULT_MARKUP = Number(process.env.MARKUP_MULTIPLIER) > 0 ? Number(process.env.MARKUP_MULTIPLIER) : 3;
const FALLBACK_RATE = Number(process.env.FALLBACK_EXCHANGE_RATE) > 0 ? Number(process.env.FALLBACK_EXCHANGE_RATE) : 2500;

// ─── Snippe (mobile money: M-Pesa, Airtel, Mixx by Yas, Halotel) ──
const SNIPPE = {
  apiKey: process.env.SNIPPE_API_KEY || '',
  baseUrl: (process.env.SNIPPE_API_BASE_URL || 'https://api.snippe.sh').replace(/\/+$/, ''),
  webhookSecret: process.env.SNIPPE_WEBHOOK_SECRET || '',
  webhookUrl: process.env.SNIPPE_WEBHOOK_URL || '',
};
const SNIPPE_ENABLED = Boolean(SNIPPE.apiKey);
const MIN_DEPOSIT_TZS = Number(process.env.MIN_DEPOSIT_TZS) > 0 ? Number(process.env.MIN_DEPOSIT_TZS) : 1000;
const MAX_DEPOSIT_TZS = Number(process.env.MAX_DEPOSIT_TZS) > 0 ? Number(process.env.MAX_DEPOSIT_TZS) : 100000000;
const RATE_REFRESH_MS = 60 * 60 * 1000;          // exchange rate refresh: every hour
const FX_AUTO_REFRESH = process.env.FX_AUTO_REFRESH !== 'false'; // false pins the DB rate
const SERVICES_REFRESH_MS = 6 * 60 * 60 * 1000;   // provider services snapshot: every 6 hours
const ORDER_POLL_MS = 60 * 1000;                  // open-order status poll: every minute
const PROVIDER_ORDER_BATCH = 100;                // provider accepts up to 100 ids per status call

// ─── Database ──────────────────────────────────────────────
const db = new Database(process.env.DB_PATH || path.join(__dirname, 'panel.db'));
db.pragma('journal_mode = WAL');
db.pragma('foreign_keys = ON');

db.exec(`
  CREATE TABLE IF NOT EXISTS users (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    username TEXT UNIQUE NOT NULL,
    email TEXT UNIQUE NOT NULL,
    password TEXT NOT NULL,
    balance_tzs REAL DEFAULT 0,
    language TEXT NOT NULL DEFAULT 'en',
    timezone INTEGER NOT NULL DEFAULT 10800,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP
  );
  CREATE TABLE IF NOT EXISTS orders (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER NOT NULL,
    techsmm_order_id TEXT,
    service_id INTEGER NOT NULL,
    link TEXT NOT NULL,
    quantity INTEGER NOT NULL,
    charge_tzs REAL NOT NULL,
    charge_usd REAL NOT NULL,
    status TEXT DEFAULT 'Pending',
    start_count TEXT DEFAULT '0',
    remains TEXT DEFAULT '0',
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    FOREIGN KEY (user_id) REFERENCES users(id)
  );
  CREATE TABLE IF NOT EXISTS deposits (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER NOT NULL,
    amount_tzs REAL NOT NULL,
    status TEXT DEFAULT 'Pending',
    method TEXT DEFAULT 'manual',
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    FOREIGN KEY (user_id) REFERENCES users(id)
  );
  CREATE TABLE IF NOT EXISTS services_cache (
    id INTEGER PRIMARY KEY,
    data TEXT NOT NULL,
    updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
  );
  CREATE TABLE IF NOT EXISTS exchange_rate (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    rate REAL NOT NULL,
    updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
  );
  CREATE TABLE IF NOT EXISTS audit_logs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    actor_user_id INTEGER,
    action TEXT NOT NULL,
    entity_type TEXT,
    entity_id TEXT,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    FOREIGN KEY (actor_user_id) REFERENCES users(id)
  );
  CREATE TABLE IF NOT EXISTS tickets (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER NOT NULL,
    subject TEXT NOT NULL,
    category TEXT NOT NULL DEFAULT 'Other',
    status TEXT NOT NULL DEFAULT 'Pending',
    priority TEXT NOT NULL DEFAULT 'Normal',
    related_order_id INTEGER,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    FOREIGN KEY (user_id) REFERENCES users(id)
  );
  CREATE TABLE IF NOT EXISTS ticket_messages (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    ticket_id INTEGER NOT NULL,
    author_user_id INTEGER NOT NULL,
    message TEXT NOT NULL,
    is_admin INTEGER NOT NULL DEFAULT 0,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    FOREIGN KEY (ticket_id) REFERENCES tickets(id) ON DELETE CASCADE,
    FOREIGN KEY (author_user_id) REFERENCES users(id)
  );
  CREATE TABLE IF NOT EXISTS known_services (
    service_id INTEGER PRIMARY KEY,
    name TEXT,
    first_seen_at DATETIME DEFAULT CURRENT_TIMESTAMP
  );
  CREATE TABLE IF NOT EXISTS service_updates (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    service_id INTEGER NOT NULL,
    kind TEXT NOT NULL,
    message TEXT NOT NULL,
    old_rate TEXT,
    new_rate TEXT,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP
  );
  CREATE TABLE IF NOT EXISTS password_resets (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER NOT NULL,
    token_hash TEXT UNIQUE NOT NULL,
    expires_at INTEGER NOT NULL,
    used_at INTEGER,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
  );
  CREATE TABLE IF NOT EXISTS child_panels (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    parent_user_id INTEGER NOT NULL,
    user_id INTEGER NOT NULL,
    domain TEXT,
    currency TEXT DEFAULT 'TZS',
    price_multiplier REAL DEFAULT 1,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    FOREIGN KEY (parent_user_id) REFERENCES users(id) ON DELETE CASCADE,
    FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
  );
  CREATE TABLE IF NOT EXISTS settings (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL,
    updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
  );
`);

// ─── Idempotent migrations for pre-existing databases ──────
function addColumn(table, column, definition) {
  const columns = db.prepare(`PRAGMA table_info(${table})`).all().map((row) => row.name);
  if (!columns.includes(column)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
}
addColumn('users', 'role', "TEXT NOT NULL DEFAULT 'user'");
addColumn('users', 'api_key', 'TEXT');
addColumn('users', 'language', "TEXT NOT NULL DEFAULT 'en'");
addColumn('users', 'timezone', 'INTEGER NOT NULL DEFAULT 10800');
addColumn('users', 'status', "TEXT NOT NULL DEFAULT 'active'");
addColumn('users', 'twofa_secret', 'TEXT');
addColumn('users', 'twofa_enabled', 'INTEGER NOT NULL DEFAULT 0');
addColumn('users', 'twofa_pending_secret', 'TEXT');
// Bumped on password change/reset so older JWTs stop working.
addColumn('users', 'token_version', 'INTEGER NOT NULL DEFAULT 0');
addColumn('users', 'parent_id', 'INTEGER');
addColumn('orders', 'refunded', 'INTEGER NOT NULL DEFAULT 0');
addColumn('orders', 'rate_used', 'REAL');
addColumn('orders', 'markup', 'REAL');
// SQLite rejects CURRENT_TIMESTAMP as an ADD COLUMN default, so the column is
// nullable and backfilled explicitly.
addColumn('orders', 'updated_at', 'DATETIME');
db.exec("UPDATE orders SET updated_at = created_at WHERE updated_at IS NULL");
addColumn('orders', 'cancel_requested', 'INTEGER NOT NULL DEFAULT 0');
addColumn('deposits', 'method_label', 'TEXT');
addColumn('deposits', 'approved_at', 'DATETIME');
addColumn('deposits', 'provider', 'TEXT');
addColumn('deposits', 'provider_reference', 'TEXT');
addColumn('deposits', 'phone', 'TEXT');
addColumn('audit_logs', 'details', 'TEXT');
addColumn('deposits', 'paid_tzs', 'REAL');
db.exec('CREATE UNIQUE INDEX IF NOT EXISTS deposits_provider_reference ON deposits(provider_reference) WHERE provider_reference IS NOT NULL');
db.exec('CREATE UNIQUE INDEX IF NOT EXISTS users_api_key_unique ON users(api_key) WHERE api_key IS NOT NULL');
try {
  db.exec('CREATE UNIQUE INDEX IF NOT EXISTS orders_techsmm_order_unique ON orders(techsmm_order_id) WHERE techsmm_order_id IS NOT NULL');
} catch {
  console.warn('Could not enforce unique provider order ids (duplicate rows already exist).');
}

// ─── Settings helpers ──────────────────────────────────────
function getSetting(key, fallback = null) {
  const row = db.prepare('SELECT value FROM settings WHERE key = ?').get(key);
  if (!row) return fallback;
  const parsed = Number(row.value);
  return Number.isFinite(parsed) && row.value.trim() !== '' ? parsed : row.value;
}
function setSetting(key, value) {
  db.prepare('INSERT OR REPLACE INTO settings (key, value, updated_at) VALUES (?, ?, datetime(\'now\'))').run(key, String(value));
}
function getMarkup() {
  const configured = Number(getSetting('markup_multiplier', DEFAULT_MARKUP));
  return Number.isFinite(configured) && configured > 0 ? configured : DEFAULT_MARKUP;
}

// Admin bootstrap: set ADMIN_EMAIL to grant that account admin on boot.
const adminEmail = String(process.env.ADMIN_EMAIL || '').trim().toLowerCase();
if (adminEmail) {
  try {
    const promoted = db.prepare("UPDATE users SET role = 'admin' WHERE lower(email) = ? AND role != 'admin'").run(adminEmail);
    if (promoted.changes > 0) console.log(`Granted admin role to ${adminEmail} (ADMIN_EMAIL)`);
  } catch (error) {
    console.error('ADMIN_EMAIL bootstrap failed:', error.message);
  }
}

// ─── Middleware ─────────────────────────────────────────────
const allowedOrigins = new Set((process.env.CORS_ORIGINS || 'http://localhost:5173').split(',').map((origin) => origin.trim()).filter(Boolean));
// Only trust X-Forwarded-For when the deployment actually sits behind a proxy;
// otherwise any client could spoof its IP and bypass every rate limit.
if (process.env.TRUST_PROXY) {
  const value = process.env.TRUST_PROXY;
  app.set('trust proxy', value === 'true' ? 1 : (Number(value) || value));
}
// Same-origin requests are always allowed: when this process serves the SPA
// itself, the browser still sends an Origin header on POST, and that origin is
// this server's own host — not necessarily in CORS_ORIGINS.
app.use(cors((req, callback) => {
  const origin = req.headers.origin;
  const selfOrigin = `${req.protocol}://${req.headers.host}`;
  if (!origin || allowedOrigins.has(origin) || origin === selfOrigin) {
    return callback(null, { origin: true, credentials: true });
  }
  return callback(new Error('Origin not allowed'));
}));
app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'same-origin');
  res.setHeader('Permissions-Policy', 'geolocation=(), microphone=(), camera=()');
  res.setHeader(
    'Content-Security-Policy',
    "default-src 'self'; script-src 'self' 'unsafe-inline' 'unsafe-eval' https://code.iconify.design; " +
    "style-src 'self' 'unsafe-inline' https://storage.perfectcdn.com; img-src 'self' data: https:; " +
    "font-src 'self' data: https:; connect-src 'self'; frame-ancestors 'none'; base-uri 'self'; form-action 'self'"
  );
  next();
});
app.use(cookieParser());
app.use(express.json({
  // Snippe signs the exact request bytes, so keep them before parsing.
  verify: (req, res, buffer) => { req.rawBody = buffer.toString('utf8'); },
}));
app.use(express.urlencoded({ extended: true }));

const rateBuckets = new Map();
function rateLimit({ windowMs, max, keyPrefix = '' }) {
  return (req, res, next) => {
    const key = `${keyPrefix}${req.ip}:${req.baseUrl}${req.path}`;
    const now = Date.now();
    const bucket = rateBuckets.get(key);
    if (!bucket || now - bucket.startedAt >= windowMs) {
      rateBuckets.set(key, { startedAt: now, count: 1 });
      return next();
    }
    bucket.count += 1;
    if (bucket.count > max) {
      res.setHeader('Retry-After', Math.ceil((bucket.startedAt + windowMs - now) / 1000));
      return res.status(429).json({ error: 'Too many requests. Please try again later.' });
    }
    next();
  };
}

// Prune expired rate-limit buckets so the map cannot grow without bound.
const rateBucketJanitor = setInterval(() => {
  const now = Date.now();
  for (const [key, bucket] of rateBuckets) {
    if (now - bucket.startedAt >= 60 * 60 * 1000) rateBuckets.delete(key);
  }
}, 10 * 60 * 1000);
rateBucketJanitor.unref();

// Limits are tunable: a busy NAT or an automated suite can legitimately exceed
// the defaults, and an operator should not have to edit code to raise them.
function limitMax(envKey, fallback) {
  const configured = Number(process.env[envKey]);
  return Number.isFinite(configured) && configured > 0 ? configured : fallback;
}

app.use('/api/login', rateLimit({ windowMs: 15 * 60 * 1000, max: limitMax('RL_LOGIN_MAX', 10) }));
app.use('/api/register', rateLimit({ windowMs: 60 * 60 * 1000, max: limitMax('RL_REGISTER_MAX', 5) }));
app.use('/api/auth', rateLimit({ windowMs: 60 * 60 * 1000, max: limitMax('RL_AUTH_MAX', 10) }));
app.use('/api/order', rateLimit({ windowMs: 60 * 60 * 1000, max: limitMax('RL_ORDER_MAX', 60) }));
app.use('/api/mass-order', rateLimit({ windowMs: 60 * 60 * 1000, max: limitMax('RL_MASS_ORDER_MAX', 10) }));
app.use('/api/deposit', rateLimit({ windowMs: 60 * 60 * 1000, max: limitMax('RL_DEPOSIT_MAX', 10) }));
app.use('/api/tickets', rateLimit({ windowMs: 60 * 60 * 1000, max: limitMax('RL_TICKET_MAX', 20) }));
app.use('/api/v2', rateLimit({ windowMs: 60 * 1000, max: limitMax('RL_API_MAX', 120) }));
app.use('/api/orders/refresh', rateLimit({ windowMs: 60 * 1000, max: limitMax('RL_REFRESH_MAX', 12) }));

function authMiddleware(req, res, next) {
  const header = String(req.headers.authorization || '');
  const token = (header.startsWith('Bearer ') ? header.slice(7) : header) || req.cookies?.token;
  if (!token) return res.status(401).json({ error: 'Not authenticated' });
  let decoded;
  try {
    decoded = jwt.verify(token, JWT_SECRET);
  } catch {
    return res.status(401).json({ error: 'Invalid token' });
  }
  // A password change or reset bumps token_version, invalidating older sessions.
  const account = db.prepare('SELECT token_version FROM users WHERE id = ?').get(decoded.id);
  if (!account) return res.status(401).json({ error: 'Invalid token' });
  if ((Number(decoded.tv) || 0) !== (Number(account.token_version) || 0)) {
    return res.status(401).json({ error: 'Session expired. Please sign in again.' });
  }
  req.user = decoded;
  next();
}

// Resolves the live user row and rejects suspended accounts.
function loadActiveUser(req, res, next) {
  const user = db.prepare('SELECT id, username, email, role, status, balance_tzs, parent_id FROM users WHERE id = ?').get(req.user.id);
  if (!user) return res.status(401).json({ error: 'User not found' });
  if (user.status !== 'active') return res.status(403).json({ error: 'Account is suspended. Contact support.' });
  req.dbUser = user;
  next();
}

function adminMiddleware(req, res, next) {
  authMiddleware(req, res, () => {
    const user = db.prepare('SELECT role FROM users WHERE id = ?').get(req.user.id);
    if (!user || user.role !== 'admin') return res.status(403).json({ error: 'Admin access required' });
    req.admin = user;
    next();
  });
}

function positiveInteger(value) {
  return Number.isSafeInteger(value) && value > 0;
}

function normalizeEmail(value) {
  return String(value || '').trim().toLowerCase();
}

function validatePassword(value) {
  const password = String(value || '');
  if (password.length < 8 || password.length > 128) return 'Password must be 8 to 128 characters';
  if (!/[a-z]/.test(password) || !/[A-Z]/.test(password) || !/\d/.test(password)) {
    return 'Password must include uppercase, lowercase, and a number';
  }
  return null;
}

function validateRegistration(username, email, password, confirmation) {
  if (!/^[a-zA-Z0-9_]{3,30}$/.test(username)) return 'Username must be 3-30 letters, numbers, or underscores';
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return 'A valid email address is required';
  const passwordError = validatePassword(password);
  if (passwordError) return passwordError;
  if (password !== confirmation) return 'Passwords do not match';
  return null;
}

function audit(actorUserId, action, entityType, entityId) {
  db.prepare('INSERT INTO audit_logs (actor_user_id, action, entity_type, entity_id) VALUES (?, ?, ?, ?)')
    .run(actorUserId ?? null, action, entityType ?? null, entityId != null ? String(entityId) : null);
}

// ─── Exchange Rate (USD → TZS) ─────────────────────────────
function storedRate() {
  return Number(db.prepare('SELECT rate FROM exchange_rate WHERE id = 1').get()?.rate) || FALLBACK_RATE;
}

async function getExchangeRate({ force = false } = {}) {
  const cached = db.prepare('SELECT * FROM exchange_rate WHERE id = 1').get();
  if (!force && cached) {
    const age = Date.now() - new Date(cached.updated_at).getTime();
    if (age < RATE_REFRESH_MS) return Number(cached.rate);
  }

  try {
    const resp = await fetch('https://open.er-api.com/v6/latest/USD', { signal: AbortSignal.timeout(10000) });
    const data = await resp.json();
    const rate = Number(data.rates?.TZS);
    if (Number.isFinite(rate) && rate > 0) {
      db.prepare(`INSERT OR REPLACE INTO exchange_rate (id, rate, updated_at) VALUES (1, ?, datetime('now'))`).run(rate);
      return rate;
    }
    console.warn('Exchange rate response did not contain a usable TZS rate.');
  } catch (e) {
    console.error('Exchange rate fetch failed:', e.message);
  }

  return Number(cached?.rate) || FALLBACK_RATE;
}

// Guarantee a rate row exists before the first order is priced.
if (!db.prepare('SELECT rate FROM exchange_rate WHERE id = 1').get()) {
  db.prepare('INSERT OR REPLACE INTO exchange_rate (id, rate, updated_at) VALUES (1, ?, datetime(\'now\'))').run(FALLBACK_RATE);
}

// ─── TechSMM API Helper ────────────────────────────────────
async function techsmmAPI(action, params = {}) {
  if (!TECHSMM_KEY) throw new Error('Provider API key is not configured');
  const body = new URLSearchParams({ key: TECHSMM_KEY, action, ...params });
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 15000);
  let resp;
  try {
    resp = await fetch(TECHSMM_API, { method: 'POST', body, signal: controller.signal });
  } finally {
    clearTimeout(timeout);
  }
  if (!resp.ok) throw new Error(`Provider returned HTTP ${resp.status}`);
  const data = await resp.json();
  if (data && typeof data === 'object' && !Array.isArray(data) && data.error) {
    throw new Error(`Provider error: ${data.error}`);
  }
  return data;
}

// ─── Provider response shapes ──────────────────────────────
// The provider is not consistent across actions:
//   status   &order=X   -> flat { charge, start_count, status, remains }
//   status   &orders=X  -> { "X": { ... } }
//   cancel   &order=X   -> { cancel: <refill id> }
//   cancel   &orders=X  -> [ { order: X, cancel: <refill id> } ]
//   refill   &orders=X  -> [ { order: X, refill: { ... } } ]
// The helpers below normalise all of those into one shape.
function providerError(payload) {
  if (!payload || typeof payload !== 'object') return null;
  return payload.error ? String(payload.error) : null;
}

function extractProviderStatus(result, orderId) {
  if (!result || typeof result !== 'object') return null;
  if (Array.isArray(result)) {
    const entry = result.find(item => item && String(item.order) === String(orderId));
    if (!entry) return null;
    const payload = entry.status !== undefined ? entry.status : entry;
    return providerError(payload) ? null : payload;
  }
  if (result[orderId] !== undefined) {
    const payload = result[orderId];
    return providerError(payload) ? null : payload;
  }
  // Flat single-order response.
  if (result.status !== undefined && !providerError(result)) return result;
  return null;
}

function extractProviderAction(result, orderId, actionKey) {
  if (!result || typeof result !== 'object') {
    return { ok: false, error: `Provider did not confirm the ${actionKey}` };
  }
  if (Array.isArray(result)) {
    const entry = result.find(item => item && (item.order != null ? String(item.order) === String(orderId) : true));
    if (!entry) return { ok: false, error: `Provider did not confirm the ${actionKey}` };
    const payload = entry[actionKey] !== undefined ? entry[actionKey] : entry;
    const error = providerError(payload);
    return error ? { ok: false, error } : { ok: true, payload };
  }
  if (result[orderId] !== undefined) {
    const payload = result[orderId];
    const error = providerError(payload);
    return error ? { ok: false, error } : { ok: true, payload };
  }
  const error = providerError(result);
  if (error) return { ok: false, error };
  if (result[actionKey] !== undefined) return { ok: true, payload: result[actionKey] };
  return { ok: false, error: `Provider did not confirm the ${actionKey}` };
}

// The provider treats an unparseable `orders` value as "no filter" and returns the
// entire order history of the shared provider account. Every provider response that
// leaves this server is therefore filtered down to the ids the caller actually asked
// for, so no other customer's orders can leak through the reseller API.
function sanitizeProviderEntries(result, allowedIds) {
  const allowed = new Set(allowedIds.map(String));
  const output = {};

  if (Array.isArray(result)) {
    for (const entry of result) {
      if (!entry || typeof entry !== 'object') continue;
      const id = entry.order ?? entry.refill ?? entry.id;
      if (id == null || !allowed.has(String(id))) continue;
      const payload = entry.cancel !== undefined ? entry.cancel
        : entry.refill !== undefined ? entry.refill
          : entry.status !== undefined ? entry.status
            : entry;
      output[String(id)] = payload;
    }
    return output;
  }

  if (!result || typeof result !== 'object') return output;
  for (const [key, value] of Object.entries(result)) {
    if (!allowed.has(String(key))) continue;
    output[key] = value;
  }
  return output;
}

// Order ids must be numeric before they are ever sent to the provider.
function parseOrderIds(value, limit = 100) {
  return String(value || '')
    .split(',')
    .map(id => id.trim())
    .filter(id => /^\d+$/.test(id))
    .slice(0, limit);
}

// ─── Services ──────────────────────────────────────────────
function normalizeService(service) {
  return {
    service: Number(service.service),
    name: String(service.name || ''),
    type: String(service.type || 'Default'),
    rate: String(service.rate ?? '0'),
    min: Number(service.min ?? 0),
    max: Number(service.max ?? 0),
    refill: Boolean(service.refill),
    cancel: Boolean(service.cancel),
    category: String(service.category || 'Uncategorized'),
  };
}

async function getServices({ force = false } = {}) {
  const cached = db.prepare('SELECT * FROM services_cache WHERE id = 1').get();
  if (!force && cached) {
    const age = Date.now() - new Date(cached.updated_at).getTime();
    if (age < SERVICES_REFRESH_MS) return JSON.parse(cached.data);
  }

  const services = await techsmmAPI('services');
  if (Array.isArray(services)) {
    const normalized = services.map(normalizeService);
    db.prepare(`INSERT OR REPLACE INTO services_cache (id, data, updated_at) VALUES (1, ?, datetime('now'))`)
      .run(JSON.stringify(normalized));
    recordServiceUpdates(normalized, cached ? JSON.parse(cached.data) : []);
    return normalized;
  }
  return services;
}

// Diffs two service snapshots and records new/enabled/disabled/rate-change events.
function recordServiceUpdates(next, previous) {
  try {
    const previousById = new Map(previous.map((service) => [Number(service.service), service]));
    const nextById = new Map(next.map((service) => [Number(service.service), service]));
    const insert = db.prepare('INSERT INTO service_updates (service_id, kind, message, old_rate, new_rate) VALUES (?, ?, ?, ?, ?)');

    const known = new Set(db.prepare('SELECT service_id FROM known_services').all().map((row) => row.service_id));
    const markKnown = db.prepare('INSERT OR IGNORE INTO known_services (service_id, name) VALUES (?, ?)');

    const record = db.transaction(() => {
      for (const service of next) {
        const id = Number(service.service);
        const before = previousById.get(id);
        if (!before) {
          const kind = known.has(id) ? 'enabled' : 'new';
          insert.run(id, kind, kind === 'enabled'
            ? `Service ${id} is enabled again`
            : `New service added: ${service.name}`, null, service.rate);
        } else if (String(before.rate) !== String(service.rate)) {
          const increased = Number(service.rate) > Number(before.rate);
          insert.run(
            id,
            increased ? 'increased' : 'decreased',
            `Rate ${increased ? 'increased' : 'decreased'} from $${before.rate} to $${service.rate}`,
            before.rate,
            service.rate
          );
        }
        markKnown.run(id, service.name);
      }

      for (const service of previous) {
        const id = Number(service.service);
        if (!nextById.has(id)) {
          insert.run(id, 'disabled', `Service ${id} was disabled`, service.rate, null);
        }
      }
    });
    record();
  } catch (error) {
    console.error('Service update diff failed:', error.message);
  }
}

function resellerMultiplierFor(userId) {
  if (!userId) return 1;
  const panel = db.prepare('SELECT price_multiplier FROM child_panels WHERE user_id = ?').get(userId);
  const multiplier = Number(panel?.price_multiplier);
  return Number.isFinite(multiplier) && multiplier >= 1 && multiplier <= 20 ? multiplier : 1;
}

// Never expose the provider's wholesale USD rate: only the retail TZS price the
// caller would actually pay (a reseller's child panel adds its own multiplier).
function convertServices(services, multiplier = 1) {
  const rate = storedRate();
  const markup = getMarkup() * multiplier;
  return services.map((s) => {
    const rateTzs = retailRateTzs(s, rate, markup);
    return {
      service: s.service,
      name: s.name,
      type: s.type,
      category: s.category,
      min: s.min,
      max: s.max,
      refill: s.refill,
      cancel: s.cancel,
      rate_tzs: rateTzs,
      min_tzs: Math.ceil((rateTzs * Number(s.min || 0)) / 1000),
      max_tzs: Math.ceil((rateTzs * Number(s.max || 0)) / 1000),
      currency: 'TZS',
    };
  });
}

function optionalUserId(req) {
  const header = String(req.headers.authorization || '');
  const token = header.startsWith('Bearer ') ? header.slice(7) : '';
  if (!token) return null;
  try {
    const decoded = jwt.verify(token, JWT_SECRET);
    const account = db.prepare('SELECT token_version FROM users WHERE id = ?').get(decoded.id);
    if (!account || (Number(decoded.tv) || 0) !== (Number(account.token_version) || 0)) return null;
    return decoded.id;
  } catch { return null; }
}

// ─── Order pricing / placement ─────────────────────────────
// The customer is shown ONE number per service: rate_tzs, the retail price for
// 1000 units (provider USD rate x exchange rate x markup, rounded up to a whole
// shilling). The charge is that same number scaled by the quantity, so the table,
// the order form total and the invoice can never disagree:
//   charge = ceil(rate_tzs * quantity / 1000), never below 1 TZS.
function retailRateTzs(service, rate, markup) {
  // Keep two decimals: rounding every service up to a whole shilling collapsed
  // different provider rates ($0.0004 / $0.0005) onto one price, which made the
  // catalogue look hardcoded. The per-1000 price stays service-specific; only the
  // final charge is rounded up to the smallest unit the wallet can hold.
  return Math.round(parseFloat(service.rate) * rate * markup * 100) / 100;
}

function priceOrder(service, quantity, multiplier = 1) {
  const rate = storedRate();
  const markup = getMarkup() * multiplier;
  const rateTzs = retailRateTzs(service, rate, markup);
  const chargeUsd = (parseFloat(service.rate) / 1000) * quantity; // provider cost
  const chargeTzs = Math.max(1, Math.ceil((rateTzs * quantity) / 1000));
  return { rate, markup, rateTzs, chargeUsd, chargeTzs };
}

function validateOrderInput(serviceId, link, quantity) {
  if (!positiveInteger(serviceId)) return 'service_id must be a positive whole number';
  if (!link || typeof link !== 'string') return 'A valid order link is required';
  if (link.length > 2048) return 'Order link is too long (max 2048 characters)';
  if (!positiveInteger(quantity)) return 'quantity must be a positive whole number';
  let parsedLink;
  try { parsedLink = new URL(link); } catch { return 'A valid order link is required'; }
  if (!['http:', 'https:'].includes(parsedLink.protocol)) return 'Order link must use HTTP or HTTPS';
  return null;
}

function validateQuantityForService(service, quantity) {
  const min = Number(service.min);
  const max = Number(service.max);
  if (Number.isFinite(min) && quantity < min) return `Quantity must be at least ${min}`;
  if (Number.isFinite(max) && quantity > max) return `Quantity must be at most ${max}`;
  return null;
}

// Charges the wallet and places the order on the provider. Refunds on any failure.
async function placeOrderForUser(userId, { serviceId, link, quantity }) {
  const services = await getServices();
  const service = services.find(s => Number(s.service) === Number(serviceId));
  if (!service) return { status: 400, error: 'Service not found' };

  const quantityError = validateQuantityForService(service, quantity);
  if (quantityError) return { status: 400, error: quantityError };

  const multiplier = resellerMultiplierFor(userId);
  const { rate, markup, chargeUsd, chargeTzs } = priceOrder(service, quantity, multiplier);
  if (!Number.isFinite(chargeTzs) || chargeTzs <= 0) return { status: 400, error: 'Unable to calculate order price' };

  const debited = db.prepare('UPDATE users SET balance_tzs = balance_tzs - ? WHERE id = ? AND balance_tzs >= ?')
    .run(chargeTzs, userId, chargeTzs);
  if (debited.changes !== 1) {
    const user = db.prepare('SELECT balance_tzs FROM users WHERE id = ?').get(userId);
    return { status: 400, error: 'Insufficient balance', required: chargeTzs, available: user?.balance_tzs || 0 };
  }

  let providerResult;
  try {
    providerResult = await techsmmAPI('add', {
      service: serviceId,
      link,
      quantity: String(quantity),
    });
  } catch (error) {
    db.prepare('UPDATE users SET balance_tzs = balance_tzs + ? WHERE id = ?').run(chargeTzs, userId);
    return { status: 502, error: 'Unable to place order. The provider did not confirm the request.', details: error.message };
  }

  if (!providerResult || !providerResult.order) {
    db.prepare('UPDATE users SET balance_tzs = balance_tzs + ? WHERE id = ?').run(chargeTzs, userId);
    return { status: 400, error: 'Order failed', details: providerResult };
  }

  let orderResult;
  try {
    orderResult = db.prepare(
      `INSERT INTO orders (user_id, techsmm_order_id, service_id, link, quantity, charge_tzs, charge_usd, status, rate_used, markup)
       VALUES (?, ?, ?, ?, ?, ?, ?, 'Pending', ?, ?)`
    ).run(userId, String(providerResult.order), serviceId, link, quantity, chargeTzs, chargeUsd, rate, markup);
    audit(userId, 'order.placed', 'order', orderResult.lastInsertRowid);
  } catch (error) {
    // The provider accepted the order but the local record failed; returning the
    // money is the only outcome the customer can verify. Log loudly for staff.
    db.prepare('UPDATE users SET balance_tzs = balance_tzs + ? WHERE id = ?').run(chargeTzs, userId);
    console.error(`Order recorded at provider ${providerResult.order} but failed locally: ${error.message}`);
    return { status: 500, error: 'The order was not recorded. Your balance has been restored.' };
  }

  return {
    status: 201,
    body: {
      order_id: orderResult.lastInsertRowid,
      techsmm_order_id: providerResult.order,
      rate_tzs: retailRateTzs(service, rate, markup),
      charge_tzs: chargeTzs,
      charge_usd: chargeUsd,
      status: 'Pending',
    },
  };
}

// Credits the wallet back for undelivered units. Refunds are applied at most once per order.
function refundOrder(order, { full = false } = {}) {
  if (order.refunded) return 0;
  let refund = 0;
  if (full) {
    refund = Number(order.charge_tzs);
  } else {
    const quantity = Number(order.quantity) || 0;
    const remains = Number(order.remains) || 0;
    if (quantity > 0 && remains > 0 && remains < quantity) {
      refund = Math.ceil((Number(order.charge_tzs) * remains) / quantity);
    }
  }
  if (refund <= 0) return 0;

  const applyRefund = db.transaction(() => {
    const changed = db.prepare('UPDATE orders SET refunded = 1 WHERE id = ? AND refunded = 0').run(order.id);
    if (changed.changes !== 1) return 0;
    db.prepare('UPDATE users SET balance_tzs = balance_tzs + ? WHERE id = ?').run(refund, order.user_id);
    return refund;
  });
  const applied = applyRefund();
  if (applied > 0) audit(null, 'order.refunded', 'order', order.id);
  return applied;
}

// ─── Routes ────────────────────────────────────────────────

// Auth: Register
app.post('/api/register', async (req, res) => {
  try {
    if (!ALLOW_REGISTRATION) return res.status(403).json({ error: 'Registration is closed. Contact support for an account.' });
    const username = String(req.body.username || '').trim();
    const email = normalizeEmail(req.body.email);
    const password = String(req.body.password || '');
    const confirmation = String(req.body.password_confirmation || '');
    const validationError = validateRegistration(username, email, password, confirmation);
    if (validationError) return res.status(400).json({ error: validationError });

    const existing = db.prepare('SELECT id FROM users WHERE email = ? OR username = ?').get(email, username);
    if (existing) return res.status(400).json({ error: 'User already exists' });

    const hash = await bcrypt.hash(password, 10);
    const result = db.prepare('INSERT INTO users (username, email, password) VALUES (?, ?, ?)').run(username, email, hash);

    const token = jwt.sign({ id: result.lastInsertRowid, username, email, tv: 0 }, JWT_SECRET, { expiresIn: '30d' });
    res.json({ token, user: { id: result.lastInsertRowid, username, email, balance_tzs: 0 } });
  } catch (e) {
    if (/UNIQUE constraint failed/i.test(e.message)) {
      return res.status(409).json({ error: 'That username or email is already registered' });
    }
    console.error('Registration failed:', e.message);
    res.status(500).json({ error: 'Unable to create account' });
  }
});

// Auth: Login
app.post('/api/login', async (req, res) => {
  try {
    const identity = String(req.body.email || '').trim().toLowerCase();
    const password = String(req.body.password || '');
    if (!identity || !password) return res.status(400).json({ error: 'Username/email and password are required' });
    const user = db.prepare('SELECT * FROM users WHERE lower(email) = ? OR lower(username) = ?').get(identity, identity);
    if (!user) return res.status(400).json({ error: 'Invalid credentials' });

    const valid = await bcrypt.compare(password, user.password);
    if (!valid) return res.status(400).json({ error: 'Invalid credentials' });
    if (user.status !== 'active') return res.status(403).json({ error: 'Account is suspended. Contact support.' });

    if (user.twofa_enabled) {
      const code = String(req.body.totp_code || req.body.code || '').trim();
      if (!code) return res.status(401).json({ error: 'Two-factor code required', requires_2fa: true });
      if (!verifyTotp(user.twofa_secret, code)) return res.status(401).json({ error: 'Invalid two-factor code', requires_2fa: true });
    }

    const token = jwt.sign({ id: user.id, username: user.username, email: user.email, tv: Number(user.token_version) || 0 }, JWT_SECRET, { expiresIn: '30d' });
    res.json({ token, user: { id: user.id, username: user.username, email: user.email, balance_tzs: user.balance_tzs, role: user.role } });
  } catch (e) {
    console.error('Login failed:', e.message);
    res.status(500).json({ error: 'Unable to sign in' });
  }
});

// Password reset: request a single-use token.
app.post('/api/auth/forgot-password', async (req, res) => {
  try {
    const email = normalizeEmail(req.body.email);
    if (!email) return res.status(400).json({ error: 'An email address is required' });
    const user = db.prepare('SELECT id, email FROM users WHERE lower(email) = ?').get(email);
    const expiresAt = Date.now() + 60 * 60 * 1000;

    if (user) {
      const token = crypto.randomBytes(32).toString('hex');
      const tokenHash = crypto.createHash('sha256').update(token).digest('hex');
      db.prepare('INSERT INTO password_resets (user_id, token_hash, expires_at) VALUES (?, ?, ?)')
        .run(user.id, tokenHash, expiresAt);
      audit(user.id, 'password.reset_requested', 'user', user.id);
      // The token never travels in the HTTP response: returning it would let
      // anyone who knows an email address take over the account. Deliver it by
      // mail/webhook; the console fallback exists only for local development.
      if (RESET_DELIVERY_URL) {
        fetch(RESET_DELIVERY_URL, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ email, token, expires_at: new Date(expiresAt).toISOString() }),
          signal: AbortSignal.timeout(10000),
        }).catch((error) => console.error('Reset delivery failed:', error.message));
      } else if (process.env.NODE_ENV !== 'production') {
        console.log(`Password reset token for ${email}: ${token}`);
      } else {
        console.warn('RESET_DELIVERY_URL is not configured; reset token was generated but not delivered.');
      }
    }

    // Always answer identically so the endpoint cannot be used to enumerate accounts.
    res.json({ success: true, message: 'If that account exists, a reset token has been issued.' });
  } catch (e) {
    console.error('Password reset request failed:', e.message);
    res.status(500).json({ error: 'Unable to start password reset' });
  }
});

// Password reset: consume the token and set a new password.
app.post('/api/auth/reset-password', async (req, res) => {
  try {
    const token = String(req.body.token || '').trim();
    const password = String(req.body.password || '');
    const confirmation = String(req.body.password_confirmation || '');
    if (!token) return res.status(400).json({ error: 'A reset token is required' });
    const validationError = validatePassword(password);
    if (validationError) return res.status(400).json({ error: validationError });
    if (password !== confirmation) return res.status(400).json({ error: 'Passwords do not match' });

    const tokenHash = crypto.createHash('sha256').update(token).digest('hex');
    const record = db.prepare('SELECT * FROM password_resets WHERE token_hash = ?').get(tokenHash);
    if (!record || record.used_at || record.expires_at < Date.now()) {
      return res.status(400).json({ error: 'This reset token is invalid or has expired' });
    }

    const hash = await bcrypt.hash(password, 12);
    const apply = db.transaction(() => {
      db.prepare('UPDATE users SET password = ?, token_version = token_version + 1 WHERE id = ?').run(hash, record.user_id);
      db.prepare("UPDATE password_resets SET used_at = datetime('now') WHERE id = ?").run(record.id);
    });
    apply();
    audit(record.user_id, 'password.reset_completed', 'user', record.user_id);
    res.json({ success: true });
  } catch (e) {
    console.error('Password reset failed:', e.message);
    res.status(500).json({ error: 'Unable to reset password' });
  }
});

// Get current user
app.get('/api/me', authMiddleware, (req, res) => {
  const user = db.prepare('SELECT id, username, email, balance_tzs, language, timezone, role, status, twofa_enabled, created_at FROM users WHERE id = ?').get(req.user.id);
  if (!user) return res.status(404).json({ error: 'User not found' });
  res.json({ user });
});

app.put('/api/account/password', authMiddleware, loadActiveUser, async (req, res) => {
  try {
    const currentPassword = String(req.body.current_password || '');
    const newPassword = String(req.body.password || '');
    const confirmation = String(req.body.confirm_password || '');
    const user = db.prepare('SELECT password FROM users WHERE id = ?').get(req.user.id);
    if (!user || !(await bcrypt.compare(currentPassword, user.password))) return res.status(400).json({ error: 'Current password is incorrect' });
    const validationError = validatePassword(newPassword);
    if (validationError) return res.status(400).json({ error: validationError });
    if (newPassword !== confirmation) return res.status(400).json({ error: 'Passwords do not match' });
    const hash = await bcrypt.hash(newPassword, 12);
    db.prepare('UPDATE users SET password = ?, token_version = token_version + 1 WHERE id = ?').run(hash, req.user.id);
    audit(req.user.id, 'password.changed', 'user', req.user.id);
    const refreshed = db.prepare('SELECT token_version FROM users WHERE id = ?').get(req.user.id);
    // Hand back a fresh token so the caller is not logged out by its own action.
    const token = jwt.sign({ id: req.user.id, username: req.user.username, email: req.user.email, tv: refreshed.token_version }, JWT_SECRET, { expiresIn: '30d' });
    res.json({ success: true, token });
  } catch (e) {
    console.error('Password change failed:', e.message);
    res.status(500).json({ error: 'Unable to change password' });
  }
});

app.put('/api/account/email', authMiddleware, loadActiveUser, async (req, res) => {
  try {
    const email = normalizeEmail(req.body.email);
    const password = String(req.body.password || '');
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return res.status(400).json({ error: 'A valid email address is required' });
    const user = db.prepare('SELECT password FROM users WHERE id = ?').get(req.user.id);
    if (!user || !(await bcrypt.compare(password, user.password))) return res.status(400).json({ error: 'Current password is incorrect' });
    const existing = db.prepare('SELECT id FROM users WHERE lower(email) = ? AND id != ?').get(email, req.user.id);
    if (existing) return res.status(409).json({ error: 'Email address is already in use' });
    db.prepare('UPDATE users SET email = ? WHERE id = ?').run(email, req.user.id);
    res.json({ success: true, email });
  } catch (e) {
    console.error('Email change failed:', e.message);
    res.status(500).json({ error: 'Unable to change email' });
  }
});

// API key: create/retrieve/revoke.
app.get('/api/account/api-key', authMiddleware, (req, res) => {
  const user = db.prepare('SELECT api_key FROM users WHERE id = ?').get(req.user.id);
  res.json({ api_key: user?.api_key || null });
});

app.post('/api/account/api-key', authMiddleware, loadActiveUser, (req, res) => {
  try {
    const apiKey = crypto.randomBytes(32).toString('hex');
    db.prepare('UPDATE users SET api_key = ? WHERE id = ?').run(apiKey, req.user.id);
    audit(req.user.id, 'api_key.generated', 'user', req.user.id);
    res.json({ api_key: apiKey });
  } catch (e) {
    console.error('API key generation failed:', e.message);
    res.status(500).json({ error: 'Unable to generate API key' });
  }
});

app.delete('/api/account/api-key', authMiddleware, loadActiveUser, (req, res) => {
  try {
    db.prepare('UPDATE users SET api_key = NULL WHERE id = ?').run(req.user.id);
    audit(req.user.id, 'api_key.revoked', 'user', req.user.id);
    res.json({ success: true });
  } catch (e) {
    console.error('API key revocation failed:', e.message);
    res.status(500).json({ error: 'Unable to revoke API key' });
  }
});

// ─── Two-factor authentication (TOTP, RFC 6238) ─────────────
const BASE32_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

function base32Encode(buffer) {
  let bits = 0;
  let value = 0;
  let output = '';
  for (const byte of buffer) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      output += BASE32_ALPHABET[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) output += BASE32_ALPHABET[(value << (5 - bits)) & 31];
  return output;
}

function base32Decode(input) {
  const clean = String(input || '').toUpperCase().replace(/=+$/, '').replace(/\s+/g, '');
  let bits = 0;
  let value = 0;
  const output = [];
  for (const char of clean) {
    const index = BASE32_ALPHABET.indexOf(char);
    if (index === -1) throw new Error('Invalid base32 secret');
    value = (value << 5) | index;
    bits += 5;
    if (bits >= 8) {
      output.push((value >>> (bits - 8)) & 255);
      bits -= 8;
    }
  }
  return Buffer.from(output);
}

function totpCode(secret, counter) {
  const key = base32Decode(secret);
  const buffer = Buffer.alloc(8);
  buffer.writeBigUInt64BE(BigInt(counter));
  const digest = crypto.createHmac('sha1', key).update(buffer).digest();
  const offset = digest[digest.length - 1] & 0x0f;
  const binary = digest.readUInt32BE(offset) & 0x7fffffff;
  return String(binary % 1000000).padStart(6, '0');
}

function verifyTotp(secret, code) {
  const candidate = String(code || '').replace(/\s+/g, '');
  if (!/^\d{6}$/.test(candidate)) return false;
  const counter = Math.floor(Date.now() / 1000 / 30);
  for (let window = -1; window <= 1; window += 1) {
    const expected = totpCode(secret, counter + window);
    if (crypto.timingSafeEqual(Buffer.from(expected), Buffer.from(candidate))) return true;
  }
  return false;
}

app.post('/api/account/2fa/generate', authMiddleware, (req, res) => {
  try {
    const secret = base32Encode(crypto.randomBytes(20));
    db.prepare('UPDATE users SET twofa_pending_secret = ?, twofa_enabled = 0 WHERE id = ?').run(secret, req.user.id);
    res.json({ secret, otpauth_url: `otpauth://totp/TechSMM:${encodeURIComponent(req.user.username)}?secret=${secret}&issuer=TechSMM` });
  } catch (e) {
    console.error('2FA generation failed:', e.message);
    res.status(500).json({ error: 'Unable to start two-factor setup' });
  }
});

app.post('/api/account/2fa/approve', authMiddleware, (req, res) => {
  try {
    const user = db.prepare('SELECT twofa_pending_secret, twofa_enabled FROM users WHERE id = ?').get(req.user.id);
    if (!user?.twofa_pending_secret) {
      return res.status(400).json({
        error: user?.twofa_enabled
          ? 'Two-factor authentication is already enabled'
          : 'Generate a two-factor secret first',
      });
    }
    if (!verifyTotp(user.twofa_pending_secret, req.body.code)) {
      return res.status(400).json({ error: 'That code is not valid' });
    }
    db.prepare('UPDATE users SET twofa_secret = ?, twofa_pending_secret = NULL, twofa_enabled = 1 WHERE id = ?')
      .run(user.twofa_pending_secret, req.user.id);
    audit(req.user.id, 'twofa.enabled', 'user', req.user.id);
    res.json({ success: true });
  } catch (e) {
    console.error('2FA approval failed:', e.message);
    res.status(500).json({ error: 'Unable to enable two-factor authentication' });
  }
});

app.delete('/api/account/2fa', authMiddleware, loadActiveUser, async (req, res) => {
  const password = String(req.body?.password || '');
  const user = db.prepare('SELECT password FROM users WHERE id = ?').get(req.user.id);
  if (!user || !(await bcrypt.compare(password, user.password))) {
    return res.status(400).json({ error: 'Current password is required to disable two-factor authentication' });
  }
  db.prepare('UPDATE users SET twofa_secret = NULL, twofa_pending_secret = NULL, twofa_enabled = 0 WHERE id = ?').run(req.user.id);
  audit(req.user.id, 'twofa.disabled', 'user', req.user.id);
  res.json({ success: true });
});

app.put('/api/account/preferences', authMiddleware, (req, res) => {
  try {
    const language = String(req.body.language || '').trim().toLowerCase();
    const timezone = Number(req.body.timezone);
    const supportedLanguages = new Set(['en', 'ru', 'tr', 'bp', 'ko', 'ar', 'bn']);
    if (!supportedLanguages.has(language)) return res.status(400).json({ error: 'Unsupported language' });
    if (!Number.isInteger(timezone) || timezone < -43200 || timezone > 50400 || timezone % 900 !== 0) {
      return res.status(400).json({ error: 'Invalid timezone' });
    }
    db.prepare('UPDATE users SET language = ?, timezone = ? WHERE id = ?').run(language, timezone, req.user.id);
    res.json({ success: true, language, timezone });
  } catch (e) {
    console.error('Account preferences update failed:', e.message);
    res.status(500).json({ error: 'Unable to update account preferences' });
  }
});

// ─── Services ──────────────────────────────────────────────
app.get('/api/services', async (req, res) => {
  try {
    const services = await getServices();
    if (!Array.isArray(services)) return res.status(500).json({ error: 'Failed to fetch services' });
    const converted = convertServices(services, resellerMultiplierFor(optionalUserId(req)));

    const categories = {};
    converted.forEach(s => {
      const cat = s.category || 'Uncategorized';
      if (!categories[cat]) categories[cat] = [];
      categories[cat].push(s);
    });

    res.json({ services: converted, categories, currency: 'TZS' });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

app.get('/api/exchange-rate', authMiddleware, async (req, res) => {
  const rate = await getExchangeRate();
  res.json({ rate, markup: getMarkup(), currency: 'TZS' });
});

app.get('/api/services/search', async (req, res) => {
  try {
    const q = String(req.query.q || '').toLowerCase().trim().slice(0, 100);
    if (!q) return res.json({ services: [] });
    const services = await getServices();
    if (!Array.isArray(services)) return res.json({ services: [] });
    // Search prices come from the same converter as the catalogue, so the quote
    // matches the order form and never exposes the wholesale USD rate.
    const results = convertServices(services, resellerMultiplierFor(optionalUserId(req)))
      .filter(s => (s.name || '').toLowerCase().includes(q) || String(s.service).includes(q) || (s.category || '').toLowerCase().includes(q))
      .slice(0, 50);
    res.json({ services: results, currency: 'TZS' });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// ─── Payment methods ───────────────────────────────────────
// ─── Snippe payments ───────────────────────────────────────
const PAYMENT_METHODS = [
  { id: 'snippe', label: 'Mobile money — M-Pesa, Airtel, Mixx by Yas, Halotel', currency: 'TZS' },
];
const SNIPPE_MIN_TZS = 500; // Snippe's own floor

function normaliseTzPhone(value) {
  const digits = String(value || '').replace(/[^\d+]/g, '').replace(/^\+/, '');
  if (/^255\d{9}$/.test(digits)) return digits;
  if (/^0\d{9}$/.test(digits)) return `255${digits.slice(1)}`;
  return null;
}

async function snippeRequest(path, { method = 'GET', body, idempotencyKey } = {}) {
  const headers = { Authorization: `Bearer ${SNIPPE.apiKey}`, Accept: 'application/json' };
  if (body) headers['Content-Type'] = 'application/json';
  if (idempotencyKey) headers['Idempotency-Key'] = String(idempotencyKey).slice(0, 30);
  const response = await fetch(`${SNIPPE.baseUrl}${path}`, {
    method,
    headers,
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(20000),
  });
  const text = await response.text();
  let payload = null;
  try { payload = text ? JSON.parse(text) : null; } catch { payload = { raw: text.slice(0, 500) }; }
  return { ok: response.ok, status: response.status, payload };
}

function snippePaymentFrom(payload) {
  // Snippe wraps results as { status, code, data: { reference, status, payment_url } }.
  const data = payload && (payload.data || payload);
  if (!data || !data.reference) return null;
  return {
    reference: String(data.reference),
    status: String(data.status || 'pending').toLowerCase(),
    paymentUrl: data.payment_url || null,
    qrCode: data.payment_qr_code || null,
  };
}

// Credits the wallet exactly once for a paid deposit. Returns a small result
// object so both the webhook and the status poll can share it.
function settleSnippeDeposit({ depositId, reference, paidAmount, source }) {
  if (!depositId && !reference) return { ok: false, reason: 'event carries no deposit reference' };
  const settle = db.transaction(() => {
    const deposit = depositId
      ? db.prepare('SELECT * FROM deposits WHERE id = ?').get(depositId)
      : db.prepare('SELECT * FROM deposits WHERE provider_reference = ?').get(reference);
    if (!deposit) return { ok: false, reason: 'unknown deposit' };
    if (deposit.status === 'Approved') return { ok: true, duplicate: true, depositId: deposit.id };
    if (deposit.status !== 'Pending') return { ok: false, reason: `deposit is ${deposit.status}` };
    const paid = Number(paidAmount);
    if (Number.isFinite(paid) && paid > 0 && paid < Number(deposit.amount_tzs)) {
      db.prepare("UPDATE deposits SET status = 'Underpaid', paid_tzs = ? WHERE id = ? AND status = 'Pending'").run(paid, deposit.id);
      audit(deposit.user_id, 'deposit.underpaid', 'deposit', deposit.id);
      return { ok: false, reason: 'amount paid is below the requested amount', depositId: deposit.id };
    }
    const updated = db.prepare("UPDATE deposits SET status = 'Approved', approved_at = datetime('now'), paid_tzs = ? WHERE id = ? AND status = 'Pending'")
      .run(Number.isFinite(paid) && paid > 0 ? paid : deposit.amount_tzs, deposit.id);
    if (updated.changes !== 1) return { ok: true, duplicate: true, depositId: deposit.id };
    db.prepare('UPDATE users SET balance_tzs = balance_tzs + ? WHERE id = ?').run(deposit.amount_tzs, deposit.user_id);
    audit(deposit.user_id, 'deposit.paid', 'deposit', deposit.id);
    return { ok: true, credited: deposit.amount_tzs, depositId: deposit.id, source };
  });
  return settle();
}

function verifySnippeWebhook(rawBody, headers) {
  const secret = SNIPPE.webhookSecret;
  if (!secret) return { ok: false, reason: 'SNIPPE_WEBHOOK_SECRET is not configured' };
  const signature = String(headers['x-webhook-signature'] || '').trim();
  if (!signature) return { ok: false, reason: 'missing X-Webhook-Signature' };
  const timestamp = String(headers['x-webhook-timestamp'] || '').trim();
  if (timestamp) {
    const age = Math.abs(Date.now() / 1000 - Number(timestamp));
    if (!Number.isFinite(age) || age > 300) return { ok: false, reason: 'stale webhook timestamp' };
  }
  const provided = Buffer.from(signature.replace(/^sha256=/, ''), 'hex');
  // Current API signs "{timestamp}.{body}"; older payloads sign the body alone.
  const candidates = [];
  if (timestamp) candidates.push(`${timestamp}.${rawBody}`);
  candidates.push(rawBody);
  for (const payload of candidates) {
    const expected = Buffer.from(crypto.createHmac('sha256', secret).update(payload).digest('hex'), 'hex');
    if (provided.length === expected.length && provided.length > 0 && crypto.timingSafeEqual(provided, expected)) {
      return { ok: true };
    }
  }
  return { ok: false, reason: 'signature mismatch' };
}

// Public deployment identity: everything a logged-out visitor may know.
app.get('/api/config', (req, res) => {
  res.json({
    brand: process.env.BRAND_NAME || 'TechSMM',
    support_email: process.env.SUPPORT_EMAIL || '',
    support_phone: process.env.SUPPORT_PHONE || '',
    currency: 'TZS',
    registration_open: ALLOW_REGISTRATION,
    payments_enabled: SNIPPE_ENABLED,
    min_deposit_tzs: Math.max(MIN_DEPOSIT_TZS, SNIPPE_MIN_TZS),
  });
});

app.get('/api/payment-methods', (req, res) => {
  res.json({
    provider: 'snippe',
    enabled: SNIPPE_ENABLED,
    methods: PAYMENT_METHODS,
    min_tzs: Math.max(MIN_DEPOSIT_TZS, SNIPPE_MIN_TZS),
    max_tzs: MAX_DEPOSIT_TZS,
  });
});

// ─── Deposits ──────────────────────────────────────────────
app.post('/api/deposit', authMiddleware, loadActiveUser, async (req, res) => {
  try {
    const amount = Number(req.body.amount);
    if (!Number.isSafeInteger(amount) || amount < Math.max(MIN_DEPOSIT_TZS, SNIPPE_MIN_TZS) || amount > MAX_DEPOSIT_TZS) {
      return res.status(400).json({ error: `Amount must be a whole number between TSH ${Math.max(MIN_DEPOSIT_TZS, SNIPPE_MIN_TZS).toLocaleString()} and TSH ${MAX_DEPOSIT_TZS.toLocaleString()}` });
    }
    if (!SNIPPE_ENABLED) {
      return res.status(503).json({ error: 'Mobile money payments are not configured. Set SNIPPE_API_KEY on the server.' });
    }
    const phone = normaliseTzPhone(req.body.phone);
    if (!phone) return res.status(400).json({ error: 'A valid Tanzanian phone number is required (e.g. 0712 345 678)' });

    const method = 'snippe';
    const result = db.prepare(
      "INSERT INTO deposits (user_id, amount_tzs, method, method_label, provider, phone) VALUES (?, ?, ?, ?, 'snippe', ?)"
    ).run(req.user.id, amount, method, PAYMENT_METHODS[0].label, phone);
    const depositId = result.lastInsertRowid;

    const payment = await snippeRequest('/v1/payments', {
      method: 'POST',
      idempotencyKey: `dep-${depositId}`,
      body: {
        payment_type: 'mobile',
        details: { amount, currency: 'TZS' },
        phone_number: phone,
        customer: {
          firstname: String(req.user.username || 'Customer').slice(0, 100),
          lastname: 'TechSMM',
          email: req.user.email,
        },
        ...(SNIPPE.webhookUrl ? { webhook_url: SNIPPE.webhookUrl } : {}),
        metadata: { deposit_id: String(depositId), user_id: String(req.user.id) },
      },
    });

    const created = snippePaymentFrom(payment.payload);
    if (!payment.ok || !created) {
      const reason = (payment.payload && (payment.payload.message || payment.payload.error)) || `provider returned ${payment.status}`;
      db.prepare("UPDATE deposits SET status = 'Failed' WHERE id = ?").run(depositId);
      audit(req.user.id, 'deposit.failed', 'deposit', depositId);
      return res.status(502).json({ error: 'The payment provider rejected the request', detail: String(reason).slice(0, 200), deposit_id: depositId });
    }

    db.prepare('UPDATE deposits SET provider_reference = ? WHERE id = ?').run(created.reference, depositId);
    audit(req.user.id, 'deposit.requested', 'deposit', depositId);
    res.status(201).json({
      deposit_id: depositId,
      reference: created.reference,
      status: 'Pending',
      amount_tzs: amount,
      phone,
      payment_url: created.paymentUrl,
      qr_code: created.qrCode,
    });
  } catch (error) {
    console.error('Deposit creation failed:', error.message);
    res.status(500).json({ error: 'Unable to create deposit request' });
  }
});

// Snippe calls this. Signature is verified over the raw body before anything is credited.
app.post('/api/webhooks/snippe', (req, res) => {
  const verification = verifySnippeWebhook(req.rawBody || '', req.headers);
  if (!verification.ok) {
    console.warn(`Snippe webhook rejected: ${verification.reason}`);
    return res.status(401).json({ error: 'Invalid webhook signature' });
  }
  const event = req.body || {};
  const data = event.data || {};
  const status = String(data.status || '').toLowerCase();
  const type = String(event.type || req.headers['x-webhook-event'] || '');
  const amount = data.amount && typeof data.amount === 'object' ? Number(data.amount.value) : Number(data.amount);
  const metadataId = data.metadata && Number(data.metadata.deposit_id);
  const reference = data.reference ? String(data.reference) : (data.session_reference ? String(data.session_reference) : null);

  if (type === 'payment.completed' || status === 'completed') {
    const settled = settleSnippeDeposit({
      depositId: Number.isSafeInteger(metadataId) && metadataId > 0 ? metadataId : null,
      reference,
      paidAmount: amount,
      source: 'webhook',
    });
    if (!settled.ok) console.warn(`Snippe webhook could not settle: ${settled.reason}`);
  } else if (['payment.failed', 'payment.voided', 'payment.expired'].includes(type)) {
    const deposit = metadataId
      ? db.prepare('SELECT * FROM deposits WHERE id = ?').get(metadataId)
      : db.prepare('SELECT * FROM deposits WHERE provider_reference = ?').get(reference);
    if (deposit && deposit.status === 'Pending') {
      db.prepare("UPDATE deposits SET status = 'Failed' WHERE id = ? AND status = 'Pending'").run(deposit.id);
      audit(deposit.user_id, 'deposit.failed', 'deposit', deposit.id);
    }
  }
  res.json({ received: true });
});

// Fallback when a webhook is late: ask Snippe for the payment and settle it.
app.get('/api/deposits/:id/status', authMiddleware, async (req, res) => {
  const depositId = Number(req.params.id);
  if (!positiveInteger(depositId)) return res.status(400).json({ error: 'Invalid deposit ID' });
  const deposit = db.prepare('SELECT * FROM deposits WHERE id = ? AND user_id = ?').get(depositId, req.user.id);
  if (!deposit) return res.status(404).json({ error: 'Deposit not found' });

  if (deposit.status === 'Pending' && deposit.provider_reference && SNIPPE_ENABLED) {
    try {
      const lookup = await snippeRequest(`/v1/payments/${encodeURIComponent(deposit.provider_reference)}`);
      const payment = snippePaymentFrom(lookup.payload);
      if (payment && payment.status === 'completed') {
        const paid = lookup.payload && lookup.payload.data && lookup.payload.data.amount
          ? Number(lookup.payload.data.amount.value)
          : deposit.amount_tzs;
        settleSnippeDeposit({ depositId: deposit.id, reference: deposit.provider_reference, paidAmount: paid, source: 'poll' });
      }
    } catch (error) {
      console.warn(`Snippe status check failed: ${error.message}`);
    }
  }
  const fresh = db.prepare('SELECT id, amount_tzs, status, method, provider_reference, created_at, approved_at FROM deposits WHERE id = ?').get(depositId);
  res.json({ deposit: fresh });
});

app.get('/api/deposits', authMiddleware, (req, res) => {
  const deposits = db.prepare('SELECT * FROM deposits WHERE user_id = ? ORDER BY created_at DESC').all(req.user.id);
  res.json({ deposits });
});

// Admin: approve deposit after verified payment confirmation
app.post('/api/admin/deposit/:id/approve', adminMiddleware, (req, res) => {
  try {
    const depositId = Number(req.params.id);
    if (!positiveInteger(depositId)) return res.status(400).json({ error: 'Invalid deposit ID' });
    const approveDeposit = db.transaction(() => {
      const deposit = db.prepare('SELECT * FROM deposits WHERE id = ?').get(depositId);
      if (!deposit) return { error: 'Deposit not found', status: 404 };
      if (deposit.status !== 'Pending') return { error: `Deposit is already ${deposit.status.toLowerCase()}`, status: 409 };
      const updated = db.prepare("UPDATE deposits SET status = 'Approved', approved_at = datetime('now') WHERE id = ? AND status = 'Pending'").run(deposit.id);
      if (updated.changes !== 1) return { error: 'Deposit was already processed', status: 409 };
      db.prepare('UPDATE users SET balance_tzs = balance_tzs + ? WHERE id = ?').run(deposit.amount_tzs, deposit.user_id);
      audit(req.user.id, 'deposit.approved', 'deposit', deposit.id);
      const user = db.prepare('SELECT balance_tzs FROM users WHERE id = ?').get(deposit.user_id);
      return { success: true, new_balance: user.balance_tzs };
    });
    const result = approveDeposit();
    if (result.error) return res.status(result.status).json({ error: result.error });
    res.json(result);
  } catch (e) {
    console.error('Deposit approval failed:', e.message);
    res.status(500).json({ error: 'Unable to approve deposit' });
  }
});

// Admin: reject a deposit request.
app.post('/api/admin/deposit/:id/reject', adminMiddleware, (req, res) => {
  try {
    const depositId = Number(req.params.id);
    if (!positiveInteger(depositId)) return res.status(400).json({ error: 'Invalid deposit ID' });
    const result = db.prepare("UPDATE deposits SET status = 'Rejected' WHERE id = ? AND status = 'Pending'").run(depositId);
    if (result.changes !== 1) return res.status(409).json({ error: 'Deposit was already processed or not found' });
    audit(req.user.id, 'deposit.rejected', 'deposit', depositId);
    res.json({ success: true });
  } catch (e) {
    console.error('Deposit rejection failed:', e.message);
    res.status(500).json({ error: 'Unable to reject deposit' });
  }
});

// ─── Orders ────────────────────────────────────────────────
app.post('/api/order', authMiddleware, loadActiveUser, async (req, res) => {
  try {
    const serviceId = Number(req.body.service_id);
    const link = String(req.body.link || '').trim();
    const quantity = Number(req.body.quantity);

    const validationError = validateOrderInput(serviceId, link, quantity);
    if (validationError) return res.status(400).json({ error: validationError });

    const result = await placeOrderForUser(req.user.id, { serviceId, link, quantity });
    res.status(result.status).json(result.body || { error: result.error, required: result.required, available: result.available, details: result.details });
  } catch (e) {
    console.error('Order creation failed:', e.message);
    res.status(502).json({ error: 'Unable to place order. The provider did not confirm the request.', details: e.message });
  }
});

// Mass order: one order per line, "service_id | link | quantity".
app.post('/api/mass-order', authMiddleware, loadActiveUser, async (req, res) => {
  try {
    const raw = String(req.body.orders || '').trim();
    if (!raw) return res.status(400).json({ error: 'Provide at least one order' });

    const lines = raw.split(/\r?\n/).map(line => line.trim()).filter(Boolean);
    if (lines.length === 0) return res.status(400).json({ error: 'Provide at least one order' });
    if (lines.length > 100) return res.status(400).json({ error: 'A mass order is limited to 100 orders' });

    const parsed = [];
    for (const [index, line] of lines.entries()) {
      const parts = line.split('|').map(part => part.trim());
      if (parts.length !== 3) {
        return res.status(400).json({ error: `Line ${index + 1} must be in the format "service_id | link | quantity"` });
      }
      const serviceId = Number(parts[0]);
      const quantity = Number(parts[2]);
      const error = validateOrderInput(serviceId, parts[1], quantity);
      if (error) return res.status(400).json({ error: `Line ${index + 1}: ${error}` });
      parsed.push({ serviceId, link: parts[1], quantity });
    }

    const results = [];
    for (const order of parsed) {
      const outcome = await placeOrderForUser(req.user.id, order);
      if (outcome.body) {
        results.push({ ok: true, ...outcome.body });
      } else {
        results.push({ ok: false, service_id: order.serviceId, link: order.link, quantity: order.quantity, error: outcome.error });
      }
    }

    const placed = results.filter(r => r.ok).length;
    res.status(placed > 0 ? 201 : 400).json({
      placed,
      failed: results.length - placed,
      results,
    });
  } catch (e) {
    console.error('Mass order failed:', e.message);
    res.status(500).json({ error: 'Unable to place mass order' });
  }
});

// Get orders
app.get('/api/orders', authMiddleware, async (req, res) => {
  const { status: filterStatus } = req.query;
  const limit = Math.min(Math.max(Number(req.query.limit) || 200, 1), 500);
  const offset = Math.max(Number(req.query.offset) || 0, 0);

  let query = 'SELECT * FROM orders WHERE user_id = ?';
  const params = [req.user.id];

  if (filterStatus) {
    query += ' AND status = ?';
    params.push(filterStatus);
  }
  query += ' ORDER BY created_at DESC, id DESC LIMIT ? OFFSET ?';
  params.push(limit, offset);

  const orders = db.prepare(query).all(...params);
  const total = db.prepare(
    filterStatus
      ? 'SELECT COUNT(*) AS count FROM orders WHERE user_id = ? AND status = ?'
      : 'SELECT COUNT(*) AS count FROM orders WHERE user_id = ?'
  ).get(...(filterStatus ? [req.user.id, filterStatus] : [req.user.id]));

  res.json({ orders, total: total.count, limit, offset });
});

// Refresh order status from TechSMM
app.post('/api/orders/refresh', authMiddleware, async (req, res) => {
  try {
    const pendingOrders = db.prepare(
      "SELECT * FROM orders WHERE user_id = ? AND status NOT IN ('Completed', 'Canceled', 'Partial')"
    ).all(req.user.id);

    if (pendingOrders.length === 0) return res.json({ updated: 0 });

    const updated = await syncOrderStatuses(pendingOrders);
    res.json({ updated });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

const ALLOWED_ORDER_STATUSES = new Set(['Pending', 'Processing', 'In progress', 'Completed', 'Partial', 'Canceled']);

// Shared status sync: applies provider status and handles refunds.
async function syncOrderStatuses(orders) {
  if (!orders.length) return 0;
  const orderIds = orders.map(o => o.techsmm_order_id).filter(id => /^\d+$/.test(String(id)));
  if (!orderIds.length) return 0;

  const statusResult = await techsmmAPI('status', { orders: orderIds.join(',') });
  // Never trust the provider payload shape: only entries for our own ids are applied.
  const entries = sanitizeProviderEntries(statusResult, orderIds);
  let updated = 0;

  for (const order of orders) {
    const providerStatus = extractProviderStatus(entries, order.techsmm_order_id);
    if (!providerStatus || !providerStatus.status) continue;

    const nextStatus = String(providerStatus.status);
    if (!ALLOWED_ORDER_STATUSES.has(nextStatus)) {
      console.warn(`Ignoring unknown provider status "${nextStatus}" for order ${order.id}`);
      continue;
    }
    const nextStart = providerStatus.start_count || '0';
    const nextRemains = providerStatus.remains || '0';

    db.prepare('UPDATE orders SET status = ?, start_count = ?, remains = ?, updated_at = datetime(\'now\') WHERE id = ?')
      .run(nextStatus, nextStart, nextRemains, order.id);
    updated += 1;

    if (nextStatus === 'Canceled') {
      refundOrder({ ...order, status: nextStatus, remains: '0' }, { full: true });
    } else if (nextStatus === 'Partial') {
      refundOrder({ ...order, status: nextStatus, remains: nextRemains });
    }
  }
  return updated;
}

// Cancel a single order (provider-side) and refund the wallet.
app.post('/api/order/:id/cancel', authMiddleware, loadActiveUser, async (req, res) => {
  try {
    const orderId = Number(req.params.id);
    if (!positiveInteger(orderId)) return res.status(400).json({ error: 'Invalid order ID' });
    const order = db.prepare('SELECT * FROM orders WHERE id = ?').get(orderId);
    if (!order) return res.status(404).json({ error: 'Order not found' });
    if (order.user_id !== req.user.id && req.dbUser.role !== 'admin') return res.status(403).json({ error: 'Access denied' });
    if (!order.techsmm_order_id) return res.status(400).json({ error: 'Order was never accepted by the provider' });
    if (['Completed', 'Canceled'].includes(order.status)) {
      return res.status(409).json({ error: `Order is already ${order.status.toLowerCase()}` });
    }

    const services = await getServices();
    const service = services.find(s => Number(s.service) === Number(order.service_id));
    if (service && service.cancel === false) {
      return res.status(400).json({ error: 'This service does not support cancellation' });
    }

    const result = await techsmmAPI('cancel', { orders: order.techsmm_order_id });
    const outcome = extractProviderAction(result, order.techsmm_order_id, 'cancel');
    if (!outcome.ok) {
      return res.status(400).json({ error: `Provider refused the cancellation: ${outcome.error}` });
    }

    db.prepare("UPDATE orders SET status = 'Canceled', updated_at = datetime('now'), cancel_requested = 1 WHERE id = ?").run(order.id);
    const refunded = refundOrder({ ...order, remains: '0' }, { full: true });
    audit(req.user.id, 'order.canceled', 'order', order.id);
    res.json({ success: true, status: 'Canceled', refunded_tzs: refunded });
  } catch (e) {
    console.error('Order cancellation failed:', e.message);
    res.status(502).json({ error: 'Unable to cancel the order', details: e.message });
  }
});

// Request a provider refill for an order that supports it.
app.post('/api/order/:id/refill', authMiddleware, loadActiveUser, async (req, res) => {
  try {
    const orderId = Number(req.params.id);
    if (!positiveInteger(orderId)) return res.status(400).json({ error: 'Invalid order ID' });
    const order = db.prepare('SELECT * FROM orders WHERE id = ?').get(orderId);
    if (!order) return res.status(404).json({ error: 'Order not found' });
    if (order.user_id !== req.user.id && req.dbUser.role !== 'admin') return res.status(403).json({ error: 'Access denied' });
    if (!order.techsmm_order_id) return res.status(400).json({ error: 'Order was never accepted by the provider' });

    const services = await getServices();
    const service = services.find(s => Number(s.service) === Number(order.service_id));
    if (service && service.refill === false) {
      return res.status(400).json({ error: 'This service does not support refill' });
    }

    const result = await techsmmAPI('refill', { order: order.techsmm_order_id });
    const outcome = extractProviderAction(result, order.techsmm_order_id, 'refill');
    if (!outcome.ok) {
      return res.status(400).json({ error: `Provider refused the refill: ${outcome.error}` });
    }
    audit(req.user.id, 'order.refill_requested', 'order', order.id);
    res.json({ success: true, provider_response: outcome.payload });
  } catch (e) {
    console.error('Order refill failed:', e.message);
    res.status(502).json({ error: 'Unable to request a refill', details: e.message });
  }
});

// ─── Child panels (reseller accounts) ──────────────────────
app.get('/api/child-panels', authMiddleware, (req, res) => {
  const panels = db.prepare(`
    SELECT child_panels.*, users.username, users.email, users.balance_tzs, users.status
    FROM child_panels JOIN users ON users.id = child_panels.user_id
    WHERE child_panels.parent_user_id = ?
    ORDER BY child_panels.id DESC
  `).all(req.user.id);
  res.json({ panels });
});

app.post('/api/child-panels', authMiddleware, loadActiveUser, async (req, res) => {
  try {
    const username = String(req.body.username || '').trim();
    const email = normalizeEmail(req.body.email);
    const password = String(req.body.password || '');
    const confirmation = String(req.body.password_confirmation || req.body.confirm_password || '');
    const domain = req.body.domain ? String(req.body.domain).trim().slice(0, 190) : null;
    const currency = String(req.body.currency || 'TZS').toUpperCase().slice(0, 8);
    const priceMultiplier = Number(req.body.price_multiplier) > 0 ? Number(req.body.price_multiplier) : 1;

    if (!/^[a-zA-Z0-9_]{3,30}$/.test(username)) return res.status(400).json({ error: 'Username must be 3-30 letters, numbers, or underscores' });
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return res.status(400).json({ error: 'A valid email address is required' });
    const passwordError = validatePassword(password);
    if (passwordError) return res.status(400).json({ error: passwordError });
    if (password !== confirmation) return res.status(400).json({ error: 'Passwords do not match' });
    if (domain) {
      try {
        const parsed = new URL(domain.includes('://') ? domain : `https://${domain}`);
        if (!['http:', 'https:'].includes(parsed.protocol)) return res.status(400).json({ error: 'Panel domain must use HTTP or HTTPS' });
      } catch {
        return res.status(400).json({ error: 'Panel domain must be a valid URL' });
      }
    }

    const existing = db.prepare('SELECT id FROM users WHERE email = ? OR username = ?').get(email, username);
    if (existing) return res.status(400).json({ error: 'User already exists' });

    const hash = await bcrypt.hash(password, 10);
    const create = db.transaction(() => {
      const user = db.prepare('INSERT INTO users (username, email, password, role, parent_id) VALUES (?, ?, ?, \'reseller\', ?)')
        .run(username, email, hash, req.user.id);
      const panel = db.prepare('INSERT INTO child_panels (parent_user_id, user_id, domain, currency, price_multiplier) VALUES (?, ?, ?, ?, ?)')
        .run(req.user.id, user.lastInsertRowid, domain, currency, priceMultiplier);
      return { userId: user.lastInsertRowid, panelId: panel.lastInsertRowid };
    });
    const created = create();
    audit(req.user.id, 'child_panel.created', 'user', created.userId);
    res.status(201).json({ user_id: created.userId, panel_id: created.panelId, username, email, domain, currency });
  } catch (e) {
    console.error('Child panel creation failed:', e.message);
    res.status(500).json({ error: 'Unable to create the child panel' });
  }
});

// ─── Provider updates feed ─────────────────────────────────
app.get('/api/updates', (req, res) => {
  const kind = String(req.query.kind || '').trim().toLowerCase();
  const limit = Math.min(Math.max(Number(req.query.limit) || 100, 1), 300);
  const allowed = new Set(['new', 'increased', 'decreased', 'enabled', 'disabled']);
  const rows = kind && allowed.has(kind)
    ? db.prepare('SELECT * FROM service_updates WHERE kind = ? ORDER BY id DESC LIMIT ?').all(kind, limit)
    : db.prepare('SELECT * FROM service_updates ORDER BY id DESC LIMIT ?').all(limit);
  res.json({ updates: rows });
});

// ─── Tickets ───────────────────────────────────────────────
app.post('/api/tickets', authMiddleware, loadActiveUser, (req, res) => {
  try {
    const subject = String(req.body.subject || '').trim();
    const message = String(req.body.message || '').trim();
    const category = String(req.body.category || subject || 'Other').trim().slice(0, 80);
    const relatedOrderId = req.body.related_order_id ? Number(req.body.related_order_id) : null;
    if (subject.length < 3 || subject.length > 120) return res.status(400).json({ error: 'Subject must be 3-120 characters' });
    if (message.length < 3 || message.length > 10000) return res.status(400).json({ error: 'Message must be 3-10,000 characters' });
    if (relatedOrderId !== null && !positiveInteger(relatedOrderId)) return res.status(400).json({ error: 'Invalid related order ID' });
    const createTicket = db.transaction(() => {
      const ticket = db.prepare('INSERT INTO tickets (user_id, subject, category, related_order_id) VALUES (?, ?, ?, ?)')
        .run(req.user.id, subject, category, relatedOrderId);
      db.prepare('INSERT INTO ticket_messages (ticket_id, author_user_id, message, is_admin) VALUES (?, ?, ?, 0)')
        .run(ticket.lastInsertRowid, req.user.id, message);
      return ticket.lastInsertRowid;
    });
    const ticketId = createTicket();
    audit(req.user.id, 'ticket.created', 'ticket', ticketId);
    res.status(201).json({ ticket_id: ticketId, status: 'Pending' });
  } catch (error) {
    console.error('Ticket creation failed:', error.message);
    res.status(500).json({ error: 'Unable to create ticket' });
  }
});

app.get('/api/tickets', authMiddleware, (req, res) => {
  const tickets = db.prepare(`
    SELECT tickets.*, COUNT(ticket_messages.id) AS message_count
    FROM tickets
    LEFT JOIN ticket_messages ON ticket_messages.ticket_id = tickets.id
    WHERE tickets.user_id = ?
    GROUP BY tickets.id
    ORDER BY tickets.updated_at DESC
  `).all(req.user.id);
  res.json({ tickets });
});

app.get('/api/tickets/:id', authMiddleware, (req, res) => {
  const ticketId = Number(req.params.id);
  if (!positiveInteger(ticketId)) return res.status(400).json({ error: 'Invalid ticket ID' });
  const ticket = db.prepare(`
    SELECT tickets.*, users.username, users.email
    FROM tickets JOIN users ON users.id = tickets.user_id
    WHERE tickets.id = ?
  `).get(ticketId);
  if (!ticket) return res.status(404).json({ error: 'Ticket not found' });
  const requester = db.prepare('SELECT role FROM users WHERE id = ?').get(req.user.id);
  if (ticket.user_id !== req.user.id && requester?.role !== 'admin') return res.status(403).json({ error: 'Access denied' });
  const messages = db.prepare(`
    SELECT ticket_messages.*, users.username AS author_username
    FROM ticket_messages JOIN users ON users.id = ticket_messages.author_user_id
    WHERE ticket_id = ? ORDER BY ticket_messages.created_at ASC
  `).all(ticketId);
  res.json({ ticket, messages });
});

app.post('/api/tickets/:id/messages', authMiddleware, loadActiveUser, (req, res) => {
  try {
    const ticketId = Number(req.params.id);
    const message = String(req.body.message || '').trim();
    if (!positiveInteger(ticketId) || message.length < 1 || message.length > 10000) return res.status(400).json({ error: 'A valid message is required' });
    const ticket = db.prepare('SELECT * FROM tickets WHERE id = ?').get(ticketId);
    if (!ticket) return res.status(404).json({ error: 'Ticket not found' });
    const requester = db.prepare('SELECT role FROM users WHERE id = ?').get(req.user.id);
    const isAdmin = requester?.role === 'admin';
    if (ticket.user_id !== req.user.id && !isAdmin) return res.status(403).json({ error: 'Access denied' });
    db.transaction(() => {
      db.prepare('INSERT INTO ticket_messages (ticket_id, author_user_id, message, is_admin) VALUES (?, ?, ?, ?)')
        .run(ticketId, req.user.id, message, isAdmin ? 1 : 0);
      db.prepare("UPDATE tickets SET status = ?, updated_at = datetime('now') WHERE id = ?")
        .run(isAdmin ? 'Answered' : 'Pending', ticketId);
      audit(req.user.id, isAdmin ? 'ticket.replied' : 'ticket.updated', 'ticket', ticketId);
    })();
    res.status(201).json({ success: true, status: isAdmin ? 'Answered' : 'Pending' });
  } catch (error) {
    console.error('Ticket message failed:', error.message);
    res.status(500).json({ error: 'Unable to add ticket message' });
  }
});

// ─── Admin ─────────────────────────────────────────────────
app.get('/api/admin/users', adminMiddleware, (req, res) => {
  const limit = Math.min(Math.max(Number(req.query.limit) || 50, 1), 100);
  const users = db.prepare('SELECT id, username, email, balance_tzs, role, status, created_at FROM users ORDER BY id DESC LIMIT ?').all(limit);
  res.json({ users });
});

// Admin: change role, adjust balance, suspend or reactivate an account.
app.patch('/api/admin/users/:id', adminMiddleware, (req, res) => {
  try {
    const userId = Number(req.params.id);
    if (!positiveInteger(userId)) return res.status(400).json({ error: 'Invalid user ID' });
    const user = db.prepare('SELECT id, role, status FROM users WHERE id = ?').get(userId);
    if (!user) return res.status(404).json({ error: 'User not found' });

    const updates = {};
    if (req.body.role !== undefined) {
      const role = String(req.body.role);
      if (!['user', 'reseller', 'admin'].includes(role)) return res.status(400).json({ error: 'Invalid role' });
      if (userId === req.user.id && role !== 'admin') return res.status(400).json({ error: 'You cannot remove your own admin role' });
      updates.role = role;
    }
    if (req.body.status !== undefined) {
      const status = String(req.body.status);
      if (!['active', 'suspended'].includes(status)) return res.status(400).json({ error: 'Invalid status' });
      if (userId === req.user.id && status !== 'active') return res.status(400).json({ error: 'You cannot suspend your own account' });
      updates.status = status;
    }

    let balanceDelta = 0;
    if (req.body.balance_delta !== undefined) {
      balanceDelta = Number(req.body.balance_delta);
      if (!Number.isFinite(balanceDelta) || !Number.isInteger(balanceDelta) || Math.abs(balanceDelta) > 100000000) {
        return res.status(400).json({ error: 'Balance adjustment must be a whole number within range' });
      }
      if (balanceDelta === 0) return res.status(400).json({ error: 'Balance adjustment cannot be zero' });
    }

    const apply = db.transaction(() => {
      if (updates.role) db.prepare('UPDATE users SET role = ? WHERE id = ?').run(updates.role, userId);
      if (updates.status) db.prepare('UPDATE users SET status = ? WHERE id = ?').run(updates.status, userId);
      if (balanceDelta !== 0) db.prepare('UPDATE users SET balance_tzs = MAX(0, balance_tzs + ?) WHERE id = ?').run(balanceDelta, userId);
      if (balanceDelta !== 0) {
        const after = db.prepare('SELECT balance_tzs FROM users WHERE id = ?').get(userId).balance_tzs;
        db.prepare('INSERT INTO audit_logs (actor_user_id, action, entity_type, entity_id, details) VALUES (?, ?, ?, ?, ?)')
          .run(req.user.id, 'user.balance_adjusted', 'user', String(userId), JSON.stringify({ delta: balanceDelta, after }));
      }
    });
    apply();

    const updated = db.prepare('SELECT id, username, email, balance_tzs, role, status FROM users WHERE id = ?').get(userId);
    res.json({ success: true, user: updated });
  } catch (e) {
    console.error('Admin user update failed:', e.message);
    res.status(500).json({ error: 'Unable to update the user' });
  }
});

app.get('/api/admin/orders', adminMiddleware, (req, res) => {
  const limit = Math.min(Math.max(Number(req.query.limit) || 100, 1), 500);
  const orders = db.prepare(`
    SELECT orders.*, users.username, users.email
    FROM orders JOIN users ON users.id = orders.user_id
    ORDER BY orders.created_at DESC LIMIT ?
  `).all(limit);
  res.json({ orders });
});

// Admin: force-cancel an order and refund the customer.
app.post('/api/admin/orders/:id/cancel', adminMiddleware, async (req, res) => {
  try {
    const orderId = Number(req.params.id);
    if (!positiveInteger(orderId)) return res.status(400).json({ error: 'Invalid order ID' });
    const order = db.prepare('SELECT * FROM orders WHERE id = ?').get(orderId);
    if (!order) return res.status(404).json({ error: 'Order not found' });
    if (['Completed', 'Canceled'].includes(order.status)) {
      return res.status(409).json({ error: `Order is already ${order.status.toLowerCase()}` });
    }

    if (order.techsmm_order_id) {
      try {
        await techsmmAPI('cancel', { orders: order.techsmm_order_id });
      } catch (error) {
        console.error('Provider cancel failed, continuing with local cancel:', error.message);
      }
    }
    db.prepare("UPDATE orders SET status = 'Canceled', updated_at = datetime('now'), cancel_requested = 1 WHERE id = ?").run(order.id);
    const refunded = refundOrder({ ...order, remains: '0' }, { full: true });
    audit(req.user.id, 'order.canceled_by_admin', 'order', order.id);
    res.json({ success: true, refunded_tzs: refunded });
  } catch (e) {
    console.error('Admin order cancel failed:', e.message);
    res.status(500).json({ error: 'Unable to cancel the order' });
  }
});

app.get('/api/admin/deposits', adminMiddleware, (req, res) => {
  const deposits = db.prepare(`
    SELECT deposits.*, users.username, users.email
    FROM deposits JOIN users ON users.id = deposits.user_id
    ORDER BY deposits.created_at DESC LIMIT 100
  `).all();
  res.json({ deposits });
});

app.get('/api/admin/tickets', adminMiddleware, (req, res) => {
  const status = String(req.query.status || '').trim();
  const params = [];
  let where = '';
  if (status) { where = 'WHERE tickets.status = ?'; params.push(status); }
  const tickets = db.prepare(`
    SELECT tickets.*, users.username, users.email, COUNT(ticket_messages.id) AS message_count
    FROM tickets JOIN users ON users.id = tickets.user_id
    LEFT JOIN ticket_messages ON ticket_messages.ticket_id = tickets.id
    ${where}
    GROUP BY tickets.id
    ORDER BY tickets.updated_at DESC LIMIT 100
  `).all(...params);
  res.json({ tickets });
});

app.patch('/api/admin/tickets/:id/status', adminMiddleware, (req, res) => {
  const ticketId = Number(req.params.id);
  const status = String(req.body.status || '').trim();
  if (!positiveInteger(ticketId) || !['Pending', 'Answered', 'Closed'].includes(status)) return res.status(400).json({ error: 'Invalid ticket status' });
  const result = db.prepare("UPDATE tickets SET status = ?, updated_at = datetime('now') WHERE id = ?").run(status, ticketId);
  if (result.changes !== 1) return res.status(404).json({ error: 'Ticket not found' });
  audit(req.user.id, 'ticket.status_changed', 'ticket', ticketId);
  res.json({ success: true, status });
});

app.get('/api/admin/audit-logs', adminMiddleware, (req, res) => {
  const logs = db.prepare(`
    SELECT audit_logs.*, users.username AS actor_username
    FROM audit_logs
    LEFT JOIN users ON users.id = audit_logs.actor_user_id
    ORDER BY audit_logs.created_at DESC LIMIT 100
  `).all();
  res.json({ logs });
});

app.get('/api/admin/overview', adminMiddleware, async (req, res) => {
  try {
    const days = Math.min(Math.max(Number(req.query.days) || 30, 1), 365);
    const start = `-${days} days`;
    const users = db.prepare(`
      SELECT
        COUNT(*) AS total,
        SUM(CASE WHEN created_at >= datetime('now', ?) THEN 1 ELSE 0 END) AS new_count,
        COALESCE(SUM(balance_tzs), 0) AS wallet_liability_tzs
      FROM users
    `).get(start);
    const orders = db.prepare(`
      SELECT
        COUNT(*) AS total,
        COALESCE(SUM(charge_tzs), 0) AS gross_charges_tzs,
        COALESCE(SUM(charge_usd), 0) AS provider_cost_usd,
        COALESCE(SUM(CASE WHEN rate_used IS NOT NULL THEN charge_usd * rate_used ELSE 0 END), 0) AS provider_cost_tzs,
        SUM(CASE WHEN status IN ('Pending', 'Processing', 'In progress') THEN 1 ELSE 0 END) AS open_count,
        SUM(CASE WHEN status IN ('Failed', 'Error') THEN 1 ELSE 0 END) AS failed_count
      FROM orders
      WHERE created_at >= datetime('now', ?)
    `).get(start);
    const deposits = db.prepare(`
      SELECT
        SUM(CASE WHEN status = 'Pending' THEN 1 ELSE 0 END) AS pending_count,
        COALESCE(SUM(CASE WHEN status = 'Pending' THEN amount_tzs ELSE 0 END), 0) AS pending_value_tzs,
        COALESCE(SUM(CASE WHEN status = 'Approved' AND created_at >= datetime('now', ?) THEN amount_tzs ELSE 0 END), 0) AS approved_value_tzs
      FROM deposits
    `).get(start);
    const audit = db.prepare("SELECT COUNT(*) AS total FROM audit_logs WHERE created_at >= datetime('now', ?)").get(start);
    const tickets = db.prepare("SELECT COUNT(*) AS open_count FROM tickets WHERE status != 'Closed'").get();
    const exchangeRate = storedRate();
    // Use the rate captured at order time when available; fall back to the current rate.
    const estimatedProviderCostTzs = Number(orders.provider_cost_tzs || 0) || Math.ceil(Number(orders.provider_cost_usd || 0) * exchangeRate);

    let provider = { available: false, balance: null, currency: null, error: 'Provider API key is not configured' };
    if (TECHSMM_KEY) {
      try {
        const providerResult = await techsmmAPI('balance');
        const balance = Number(providerResult?.balance);
        if (Number.isFinite(balance)) provider = { available: true, balance, currency: providerResult.currency || 'USD' };
        else provider.error = 'Provider returned an invalid balance';
      } catch (error) {
        provider.error = 'Provider balance unavailable';
        console.error('Provider balance lookup failed:', error.message);
      }
    }

    res.json({
      period_days: days,
      exchange_rate: exchangeRate,
      markup: getMarkup(),
      users: { total: Number(users.total || 0), new_count: Number(users.new_count || 0), wallet_liability_tzs: Number(users.wallet_liability_tzs || 0) },
      orders: {
        total: Number(orders.total || 0),
        gross_charges_tzs: Number(orders.gross_charges_tzs || 0),
        estimated_provider_cost_tzs: Math.ceil(estimatedProviderCostTzs),
        estimated_margin_tzs: Math.floor(Number(orders.gross_charges_tzs || 0) - estimatedProviderCostTzs),
        open_count: Number(orders.open_count || 0),
        failed_count: Number(orders.failed_count || 0),
      },
      deposits: { pending_count: Number(deposits.pending_count || 0), pending_value_tzs: Number(deposits.pending_value_tzs || 0), approved_value_tzs: Number(deposits.approved_value_tzs || 0) },
      support: { open_count: Number(tickets.open_count || 0) },
      audit_events: Number(audit.total || 0),
      provider,
    });
  } catch (error) {
    console.error('Admin overview failed:', error.message);
    res.status(500).json({ error: 'Unable to load admin overview' });
  }
});

// Admin: platform settings (markup multiplier).
app.put('/api/admin/settings', adminMiddleware, (req, res) => {
  try {
    if (req.body.markup_multiplier !== undefined) {
      const markup = Number(req.body.markup_multiplier);
      if (!Number.isFinite(markup) || markup < 1 || markup > 20) {
        return res.status(400).json({ error: 'Markup must be between 1 and 20' });
      }
      setSetting('markup_multiplier', markup);
      audit(req.user.id, 'settings.updated', 'setting', 'markup_multiplier');
    }
    if (req.body.exchange_rate !== undefined) {
      const rate = Number(req.body.exchange_rate);
      if (!Number.isFinite(rate) || rate < 100 || rate > 100000) {
        return res.status(400).json({ error: 'Exchange rate must be between 100 and 100,000 TZS per USD' });
      }
      db.prepare(`INSERT OR REPLACE INTO exchange_rate (id, rate, updated_at) VALUES (1, ?, datetime('now'))`).run(rate);
      audit(req.user.id, 'settings.updated', 'setting', 'exchange_rate');
    }
    res.json({ success: true, markup_multiplier: getMarkup(), exchange_rate: storedRate() });
  } catch (e) {
    console.error('Admin settings update failed:', e.message);
    res.status(500).json({ error: 'Unable to update settings' });
  }
});

// ─── Reseller API v2 (documented on /api and /api-dashboard) ─
app.post('/api/v2', async (req, res) => {
  const key = String(req.body.key || '').trim();
  const action = String(req.body.action || '').trim().toLowerCase();
  if (!key) return res.json({ error: 'No API key supplied' });

  const owner = db.prepare('SELECT id, username, email, balance_tzs, role, status FROM users WHERE api_key = ?').get(key);
  if (!owner) return res.json({ error: 'Invalid API key' });
  if (owner.status !== 'active') return res.json({ error: 'Account is suspended' });

  try {
    if (action === 'services') {
      const services = await getServices();
      return res.json(convertServices(services, resellerMultiplierFor(owner.id)));
    }

    if (action === 'balance') {
      const user = db.prepare('SELECT balance_tzs FROM users WHERE id = ?').get(owner.id);
      return res.json({ balance: Number(user.balance_tzs || 0).toFixed(2), currency: 'TZS' });
    }

    if (action === 'add') {
      const serviceId = Number(req.body.service);
      const link = String(req.body.link || '').trim();
      const quantity = Number(req.body.quantity);
      const validationError = validateOrderInput(serviceId, link, quantity);
      if (validationError) return res.json({ error: validationError });

      const result = await placeOrderForUser(owner.id, { serviceId, link, quantity });
      if (result.body) return res.json({ order: result.body.techsmm_order_id });
      return res.json({ error: result.error, required: result.required, available: result.available });
    }

    if (action === 'status') {
      if (req.body.order) {
        const providerOrderId = String(req.body.order).trim();
        if (!/^\d+$/.test(providerOrderId)) return res.json({ error: 'Incorrect order ID' });
        const order = db.prepare('SELECT * FROM orders WHERE user_id = ? AND techsmm_order_id = ?')
          .get(owner.id, providerOrderId);
        if (!order) return res.json({ error: 'Incorrect order ID' });
        const providerStatus = await techsmmAPI('status', { order: providerOrderId });
        const entry = extractProviderStatus(providerStatus, providerOrderId);
        return res.json(entry || { error: 'Incorrect order ID' });
      }
      if (req.body.orders) {
        const ids = parseOrderIds(req.body.orders);
        if (ids.length === 0) return res.json({ error: 'No orders supplied' });
        // Only ids that belong to the caller may be queried or returned.
        const owned = db.prepare(
          `SELECT techsmm_order_id FROM orders WHERE user_id = ? AND techsmm_order_id IN (${ids.map(() => '?').join(',')})`
        ).all(owner.id, ...ids).map(row => row.techsmm_order_id);
        if (owned.length === 0) return res.json({ error: 'Incorrect order ID' });

        const providerStatus = await techsmmAPI('status', { orders: owned.join(',') });
        const sanitized = sanitizeProviderEntries(providerStatus, owned);
        const output = {};
        for (const id of owned) output[id] = sanitized[id] || { error: 'Incorrect order ID' };
        return res.json(output);
      }
      return res.json({ error: 'No order supplied' });
    }

    if (action === 'cancel') {
      const ids = parseOrderIds(req.body.orders || req.body.order);
      if (ids.length === 0) return res.json({ error: 'No orders supplied' });
      const results = {};
      for (const providerOrderId of ids) {
        const order = db.prepare('SELECT * FROM orders WHERE user_id = ? AND techsmm_order_id = ?').get(owner.id, providerOrderId);
        if (!order) { results[providerOrderId] = { error: 'Incorrect order ID' }; continue; }
        if (['Completed', 'Canceled'].includes(order.status)) { results[providerOrderId] = { error: 'Order is already finished' }; continue; }
        try {
          const providerResult = await techsmmAPI('cancel', { orders: providerOrderId });
          const outcome = extractProviderAction(providerResult, providerOrderId, 'cancel');
          if (!outcome.ok) { results[providerOrderId] = { error: outcome.error }; continue; }
          db.prepare("UPDATE orders SET status = 'Canceled', updated_at = datetime('now'), cancel_requested = 1 WHERE id = ?").run(order.id);
          refundOrder({ ...order, remains: '0' }, { full: true });
          results[providerOrderId] = { cancel: 'Success' };
        } catch (error) {
          results[providerOrderId] = { error: error.message };
        }
      }
      return res.json(results);
    }

    if (action === 'refill') {
      const ids = parseOrderIds(req.body.order || req.body.orders);
      if (ids.length === 0) return res.json({ error: 'No orders supplied' });
      const results = {};
      for (const providerOrderId of ids) {
        const order = db.prepare('SELECT * FROM orders WHERE user_id = ? AND techsmm_order_id = ?').get(owner.id, providerOrderId);
        if (!order) { results[providerOrderId] = { error: 'Incorrect order ID' }; continue; }
        try {
          const providerResult = await techsmmAPI('refill', { order: providerOrderId });
          const outcome = extractProviderAction(providerResult, providerOrderId, 'refill');
          if (!outcome.ok) { results[providerOrderId] = { error: outcome.error }; continue; }
          audit(owner.id, 'order.refill_requested', 'order', order.id);
          results[providerOrderId] = { refill: 'Success' };
        } catch (error) {
          results[providerOrderId] = { error: error.message };
        }
      }
      return res.json(results);
    }

    if (action === 'refill_status') {
      const ids = parseOrderIds(req.body.refills || req.body.refill);
      if (ids.length === 0) return res.json({ error: 'No refills supplied' });
      const providerResult = await techsmmAPI('refill_status', { refills: ids.join(',') });
      return res.json(sanitizeProviderEntries(providerResult, ids));
    }

    return res.json({ error: 'Invalid action' });
  } catch (error) {
    console.error('Reseller API error:', error.message);
    return res.json({ error: error.message });
  }
});

// ─── Static frontend in production ─────────────────────────
// STATIC_DIR lets a single-host deployment serve the Vite build from anywhere.
// The default keeps the historical layout (a dist/ directory beside the backend).
const staticDir = process.env.STATIC_DIR
  ? path.resolve(process.env.STATIC_DIR)
  : path.join(__dirname, '../dist');
const distIndex = path.join(staticDir, 'index.html');
if (fs.existsSync(staticDir)) {
  app.use(express.static(staticDir));
}
// Liveness/readiness probe for load balancers and uptime monitors.
app.get('/api/health', (req, res) => {
  let database = false;
  try { db.prepare('SELECT 1').get(); database = true; } catch { database = false; }
  const cached = db.prepare('SELECT COUNT(*) AS count FROM services_cache').get();
  res.status(database ? 200 : 503).json({
    status: database ? 'ok' : 'degraded',
    uptime_seconds: Math.floor(process.uptime()),
    database,
    provider_configured: Boolean(TECHSMM_KEY),
    payments_configured: SNIPPE_ENABLED,
    services_cached: Number(cached?.count || 0),
    currency: 'TZS',
  });
});

app.get('/{*splat}', (req, res) => {
  // Unknown API routes must answer with JSON, never with the SPA shell.
  if (req.path === '/api' || req.path.startsWith('/api/')) {
    return res.status(404).json({ error: 'Not found' });
  }
  if (fs.existsSync(distIndex)) return res.sendFile(distIndex);
  res.json({ status: 'ok', service: 'techsmm-api', api: '/api' });
});

// ─── Background jobs ───────────────────────────────────────
async function pollOpenOrders() {
  try {
    const open = db.prepare(
      "SELECT * FROM orders WHERE techsmm_order_id IS NOT NULL AND status NOT IN ('Completed', 'Canceled', 'Partial')"
    ).all();
    if (!open.length) return;

    for (let index = 0; index < open.length; index += PROVIDER_ORDER_BATCH) {
      const batch = open.slice(index, index + PROVIDER_ORDER_BATCH);
      try {
        await syncOrderStatuses(batch);
      } catch (error) {
        console.error('Order poll failed:', error.message);
      }
    }
  } catch (error) {
    console.error('Order poll failed:', error.message);
  }
}

const orderPoller = setInterval(pollOpenOrders, ORDER_POLL_MS);
orderPoller.unref();

const rateRefresher = setInterval(() => {
  if (!FX_AUTO_REFRESH) return;
  getExchangeRate({ force: true }).catch(error => console.error('Rate refresh failed:', error.message));
}, RATE_REFRESH_MS);
rateRefresher.unref();

const servicesRefresher = setInterval(() => {
  getServices({ force: true }).catch(error => console.error('Service refresh failed:', error.message));
}, SERVICES_REFRESH_MS);
servicesRefresher.unref();

// ─── Start ─────────────────────────────────────────────────
app.listen(PORT, async () => {
  try {
    console.log(`Backend running on http://localhost:${PORT}`);

    const rate = await getExchangeRate();
    console.log(`Exchange rate: 1 USD = ${rate} TZS (markup: ${getMarkup()}x)`);

    if (TECHSMM_KEY) {
      try {
        const services = await getServices({ force: true });
        console.log(`Cached ${Array.isArray(services) ? services.length : 0} services`);
      } catch (error) {
        console.error('Service cache warm-up failed:', error.message);
      }
    } else {
      console.warn('Skipping provider service cache; configure TECHSMM_API_KEY to enable services and orders.');
    }
  } catch (error) {
    console.error('Startup task failed:', error.message);
  }
});
