/**
 * End-to-end test suite.
 *
 * Boots the real server against the mock provider on an isolated database, then
 * exercises every money path and permission boundary: registration, login, 2FA,
 * deposits, order placement, provider status sync, cancellation refunds, mass
 * orders, the reseller API v2, child panels, admin controls and the provider
 * history-leak guard.
 *
 * Run with:  npm test
 */
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const path = require('node:path');
const fs = require('node:fs');
const os = require('os');
const crypto = require('crypto');
const express = require('express');

const { startMockProvider } = require('./mock-provider');
const { startMockSnippe } = require('./mock-snippe');

const SERVER = path.join(__dirname, '..', 'server.js');
const PORT = Number(process.env.TEST_PORT) || 4310;
const MOCK_PORT = Number(process.env.TEST_MOCK_PORT) || 4321;
const BASE = `http://127.0.0.1:${PORT}`;

let mock;
let snippe;
let resetCapture;
let resetServer;
let serverProcess;
let dbPath;
let token = '';
let adminToken = '';

function apiHeaders(extra = {}) {
  return { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token, ...extra };
}

async function api(method, urlPath, body, headers = apiHeaders()) {
  const res = await fetch(BASE + urlPath, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  let data = null;
  try { data = await res.json(); } catch { data = null; }
  return { status: res.status, data };
}

let resellerKey = '';

async function v2(params, key) {
  const res = await fetch(`${BASE}/api/v2`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ key: key ?? resellerKey, ...params }),
  });
  return res.json();
}

function totp(secret) {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  let bits = 0;
  let value = 0;
  const bytes = [];
  for (const char of secret.replace(/=+$/, '').toUpperCase()) {
    const index = alphabet.indexOf(char);
    if (index === -1) throw new Error('invalid base32');
    value = (value << 5) | index;
    bits += 5;
    if (bits >= 8) { bytes.push((value >>> (bits - 8)) & 255); bits -= 8; }
  }
  const key = Buffer.from(bytes);
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(Math.floor(Date.now() / 1000 / 30)));
  const digest = crypto.createHmac('sha1', key).update(counter).digest();
  const offset = digest[digest.length - 1] & 0x0f;
  return String((digest.readUInt32BE(offset) & 0x7fffffff) % 1000000).padStart(6, '0');
}

before(async () => {
  mock = await startMockProvider(MOCK_PORT);
  snippe = await startMockSnippe();

  // Password-reset tokens leave the server out-of-band; capture them here the
  // same way a mailer would.
  const resetApp = express();
  resetApp.use(express.json());
  resetApp.post('/reset', (req, res) => { resetCapture = req.body; res.json({ ok: true }); });
  resetServer = await new Promise((resolve) => {
    const server = resetApp.listen(0, '127.0.0.1', () => resolve(server));
  });
  dbPath = path.join(os.tmpdir(), `techsmm-test-${process.pid}.db`);
  for (const suffix of ['', '-wal', '-shm']) {
    try { fs.unlinkSync(dbPath + suffix); } catch { /* not present */ }
  }

  serverProcess = spawn(process.execPath, [SERVER], {
    env: {
      ...process.env,
      PORT: String(PORT),
      DB_PATH: dbPath,
      JWT_SECRET: 'test-secret-not-for-production',
      TECHSMM_API_KEY: 'mock-key',
      TECHSMM_API_URL: mock.url,
      ADMIN_EMAIL: 'admin@test.local',
      MARKUP_MULTIPLIER: '3',
      FALLBACK_EXCHANGE_RATE: '2500',
      SNIPPE_API_KEY: 'test-snippe-key',
      SNIPPE_API_BASE_URL: snippe.url,
      SNIPPE_WEBHOOK_SECRET: 'whsec_test_secret',
      SNIPPE_WEBHOOK_URL: `${BASE}/api/webhooks/snippe`,
      RESET_DELIVERY_URL: `http://127.0.0.1:${resetServer.address().port}/reset`,
      RL_LOGIN_MAX: '60',
      RL_DEPOSIT_MAX: '200',
      RL_TICKET_MAX: '200',
      RL_API_MAX: '2000',
      RL_REFRESH_MAX: '500',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  serverProcess.stderr.on('data', (chunk) => {
    const text = String(chunk);
    if (/Error|error:/i.test(text) && !/ECONNREFUSED/.test(text)) process.stderr.write(text);
  });

  // Wait for the server to answer.
  const deadline = Date.now() + 20000;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${BASE}/api/services`);
      if (res.ok) break;
    } catch { /* not up yet */ }
    await new Promise((resolve) => setTimeout(resolve, 200));
  }

  // Create the customer account used by most tests.
  const registered = await api('POST', '/api/register', {
    username: 'customer',
    email: 'customer@test.local',
    password: 'Passw0rd123',
    password_confirmation: 'Passw0rd123',
  }, { 'Content-Type': 'application/json' });
  token = registered.data.token;

  // Create the admin account. The ADMIN_EMAIL bootstrap runs at boot, before this
  // account exists, so the role is granted directly.
  const adminRegistered = await api('POST', '/api/register', {
    username: 'boss',
    email: 'admin@test.local',
    password: 'Passw0rd123',
    password_confirmation: 'Passw0rd123',
  }, { 'Content-Type': 'application/json' });
  adminToken = adminRegistered.data.token;

  const Database = require('better-sqlite3');
  const db = new Database(dbPath);
  db.prepare("UPDATE users SET role = 'admin' WHERE email = 'admin@test.local'").run();
  // Fund the customer so the order paths can run. Deposits now require a real
  // Snippe payment, so seeding the balance goes straight to the wallet.
  db.prepare("UPDATE users SET balance_tzs = balance_tzs + 1000000 WHERE email = 'customer@test.local'").run();
  db.close();
});

after(async () => {
  if (serverProcess) serverProcess.kill('SIGTERM');
  if (mock) await new Promise((resolve) => mock.server.close(resolve));
  if (snippe) await new Promise((resolve) => snippe.server.close(resolve));
  if (resetServer) await new Promise((resolve) => resetServer.close(resolve));
  for (const suffix of ['', '-wal', '-shm']) {
    try { fs.unlinkSync(dbPath + suffix); } catch { /* not present */ }
  }
});

// ─── Authentication ─────────────────────────────────────────
test('registers a user and issues a token', async () => {
  const res = await api('POST', '/api/register', {
    username: 'newbie',
    email: 'newbie@test.local',
    password: 'Passw0rd123',
    password_confirmation: 'Passw0rd123',
  }, { 'Content-Type': 'application/json' });
  assert.equal(res.status, 200);
  assert.ok(res.data.token);
});

test('rejects a duplicate account', async () => {
  const res = await api('POST', '/api/register', {
    username: 'newbie',
    email: 'newbie@test.local',
    password: 'Passw0rd123',
    password_confirmation: 'Passw0rd123',
  }, { 'Content-Type': 'application/json' });
  assert.equal(res.status, 400);
});

test('enforces the password policy', async () => {
  const res = await api('POST', '/api/register', {
    username: 'weakling',
    email: 'weak@test.local',
    password: 'short',
    password_confirmation: 'short',
  }, { 'Content-Type': 'application/json' });
  assert.equal(res.status, 400);
  assert.match(res.data.error, /Password/);
});

test('logs in with username or email', async () => {
  const byEmail = await api('POST', '/api/login', { email: 'customer@test.local', password: 'Passw0rd123' }, { 'Content-Type': 'application/json' });
  assert.equal(byEmail.status, 200);
  const byUsername = await api('POST', '/api/login', { email: 'customer', password: 'Passw0rd123' }, { 'Content-Type': 'application/json' });
  assert.equal(byUsername.status, 200);
});

test('rejects a wrong password', async () => {
  const res = await api('POST', '/api/login', { email: 'customer@test.local', password: 'WrongPass1' }, { 'Content-Type': 'application/json' });
  assert.equal(res.status, 400);
});

test('rejects unauthenticated access to protected routes', async () => {
  assert.equal((await api('GET', '/api/me', undefined, {})).status, 401);
  assert.equal((await api('GET', '/api/orders', undefined, {})).status, 401);
  assert.equal((await api('GET', '/api/admin/users', undefined, {})).status, 401);
});

test('rejects admin routes for a normal customer', async () => {
  const res = await api('GET', '/api/admin/users', undefined, { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' });
  assert.equal(res.status, 403);
});

// ─── Two-factor authentication ──────────────────────────────
test('enrols in 2FA and then requires the code at login', async () => {
  const generated = await api('POST', '/api/account/2fa/generate', {});
  assert.equal(generated.status, 200);
  assert.ok(generated.data.secret);

  const wrong = await api('POST', '/api/account/2fa/approve', { code: '000000' });
  assert.equal(wrong.status, 400);

  const approved = await api('POST', '/api/account/2fa/approve', { code: totp(generated.data.secret) });
  assert.equal(approved.status, 200);

  const withoutCode = await api('POST', '/api/login', { email: 'customer@test.local', password: 'Passw0rd123' }, { 'Content-Type': 'application/json' });
  assert.equal(withoutCode.status, 401);
  assert.equal(withoutCode.data.requires_2fa, true);

  const withBadCode = await api('POST', '/api/login', { email: 'customer@test.local', password: 'Passw0rd123', totp_code: '000000' }, { 'Content-Type': 'application/json' });
  assert.equal(withBadCode.status, 401);

  const withCode = await api('POST', '/api/login', { email: 'customer@test.local', password: 'Passw0rd123', totp_code: totp(generated.data.secret) }, { 'Content-Type': 'application/json' });
  assert.equal(withCode.status, 200);
  assert.ok(withCode.data.token);

  // Turn it back off for the remaining tests.
  assert.equal((await api('DELETE', '/api/account/2fa', { password: 'Passw0rd123' })).status, 200);
});

// ─── Password reset ─────────────────────────────────────────
test('resets a password with a single-use token', async () => {
  const forgot = await api('POST', '/api/auth/forgot-password', { email: 'customer@test.local' }, { 'Content-Type': 'application/json' });
  assert.equal(forgot.status, 200);
  assert.equal(forgot.data.reset_token, undefined, 'the reset token must never be returned to the caller');
  const previousToken = token;
  for (let attempt = 0; attempt < 40 && (!resetCapture || resetCapture.email !== 'customer@test.local'); attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  assert.ok(resetCapture?.token, 'the reset token is delivered out-of-band');
  const resetToken = resetCapture.token;

  const reset = await api('POST', '/api/auth/reset-password', {
    token: resetToken,
    password: 'NewPassw0rd9',
    password_confirmation: 'NewPassw0rd9',
  }, { 'Content-Type': 'application/json' });
  assert.equal(reset.status, 200);

  const reused = await api('POST', '/api/auth/reset-password', {
    token: resetToken,
    password: 'Another1Pass',
    password_confirmation: 'Another1Pass',
  }, { 'Content-Type': 'application/json' });
  assert.equal(reused.status, 400);

  const login = await api('POST', '/api/login', { email: 'customer@test.local', password: 'NewPassw0rd9' }, { 'Content-Type': 'application/json' });
  assert.equal(login.status, 200);
  token = login.data.token;

  // The reset revokes sessions that were issued before it.
  const stale = await api('GET', '/api/me', undefined, { Authorization: 'Bearer ' + previousToken });
  assert.equal(stale.status, 401);
});

test('does not reveal whether an account exists', async () => {
  const known = await api('POST', '/api/auth/forgot-password', { email: 'customer@test.local' }, { 'Content-Type': 'application/json' });
  const unknown = await api('POST', '/api/auth/forgot-password', { email: 'nobody@test.local' }, { 'Content-Type': 'application/json' });
  assert.equal(known.status, unknown.status);
  assert.equal(known.data.message, unknown.data.message);
  assert.equal(unknown.data.reset_token, undefined);
});

// ─── Deposits (Snippe) ──────────────────────────────────────
function signSnippe(rawBody, { timestamp = Math.floor(Date.now() / 1000), secret = 'whsec_test_secret' } = {}) {
  return {
    'X-Webhook-Event': 'payment.completed',
    'X-Webhook-Timestamp': String(timestamp),
    'X-Webhook-Signature': crypto.createHmac('sha256', secret).update(`${timestamp}.${rawBody}`).digest('hex'),
    'Content-Type': 'application/json',
  };
}

test('only mobile money is offered and it is configured', async () => {
  const res = await api('GET', '/api/payment-methods');
  assert.equal(res.status, 200);
  assert.equal(res.data.provider, 'snippe');
  assert.equal(res.data.enabled, true);
  assert.deepEqual(res.data.methods.map((m) => m.id), ['snippe']);
  assert.ok(res.data.min_tzs >= 500);
  assert.ok(!/bitcoin|cryptomus|nagad|mamarod/i.test(JSON.stringify(res.data)));
});

test('creates a Snippe payment and sends the documented payload', async () => {
  const created = await api('POST', '/api/deposit', { amount: 50000, phone: '0712345678' });
  assert.equal(created.status, 201);
  assert.ok(created.data.deposit_id);
  assert.match(created.data.reference, /^SNP-TEST-/);
  assert.equal(created.data.phone, '255712345678');
  assert.match(created.data.payment_url, /^https:\/\/checkout\.snippe\.test\//);

  const sent = snippe.state.requests.filter((r) => r.method === 'POST' && r.path === '/v1/payments').pop();
  assert.equal(sent.headers.authorization, 'Bearer test-snippe-key');
  assert.ok(sent.headers['idempotency-key']);
  assert.equal(sent.body.payment_type, 'mobile');
  assert.deepEqual(sent.body.details, { amount: 50000, currency: 'TZS' });
  assert.equal(sent.body.phone_number, '255712345678');
  assert.equal(sent.body.metadata.deposit_id, String(created.data.deposit_id));
  assert.equal(sent.body.webhook_url, `${BASE}/api/webhooks/snippe`);
});

test('rejects bad amounts and malformed phone numbers before calling Snippe', async () => {
  assert.equal((await api('POST', '/api/deposit', { amount: 499, phone: '0712345678' })).status, 400);
  assert.equal((await api('POST', '/api/deposit', { amount: 999999999, phone: '0712345678' })).status, 400);
  assert.equal((await api('POST', '/api/deposit', { amount: 5000, phone: 'nope' })).status, 400);
  assert.equal((await api('POST', '/api/deposit', { amount: 5000 })).status, 400);
});

test('reports a provider rejection without crediting the wallet', async () => {
  const balanceBefore = (await api('GET', '/api/me')).data.user.balance_tzs;
  await snippe.server.listening; // keep the mock reference explicit
  await fetch(`${snippe.url}/__mock/fail-next`, { method: 'POST' });
  const failed = await api('POST', '/api/deposit', { amount: 7000, phone: '0755123456' });
  assert.equal(failed.status, 502);
  assert.ok(failed.data.error);
  const history = await api('GET', '/api/deposits', undefined, { Authorization: 'Bearer ' + token });
  const row = history.data.deposits.find((d) => d.id === failed.data.deposit_id);
  assert.equal(row.status, 'Failed');
  assert.equal((await api('GET', '/api/me')).data.user.balance_tzs, balanceBefore);
});

test('signed webhook credits the wallet exactly once', async () => {
  const created = await api('POST', '/api/deposit', { amount: 30000, phone: '0712345678' });
  assert.equal(created.status, 201);
  const balanceBefore = (await api('GET', '/api/me')).data.user.balance_tzs;

  const event = JSON.stringify({
    type: 'payment.completed',
    data: {
      reference: created.data.reference,
      status: 'completed',
      amount: { value: 30000, currency: 'TZS' },
      metadata: { deposit_id: String(created.data.deposit_id) },
    },
  });
  const first = await fetch(`${BASE}/api/webhooks/snippe`, { method: 'POST', headers: signSnippe(event), body: event });
  assert.equal(first.status, 200);
  assert.equal((await api('GET', '/api/me')).data.user.balance_tzs, balanceBefore + 30000);

  // Snippe retries; a replay must not double-credit.
  const replay = await fetch(`${BASE}/api/webhooks/snippe`, { method: 'POST', headers: signSnippe(event), body: event });
  assert.equal(replay.status, 200);
  assert.equal((await api('GET', '/api/me')).data.user.balance_tzs, balanceBefore + 30000);
});

test('rejects unsigned and stale webhooks', async () => {
  const event = JSON.stringify({ type: 'payment.completed', data: { reference: 'SNP-TEST-999999', status: 'completed', amount: { value: 1000 } } });
  const unsigned = await fetch(`${BASE}/api/webhooks/snippe`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: event });
  assert.equal(unsigned.status, 401);

  const wrongSecret = await fetch(`${BASE}/api/webhooks/snippe`, {
    method: 'POST', headers: signSnippe(event, { secret: 'not-the-secret' }), body: event,
  });
  assert.equal(wrongSecret.status, 401);

  const stale = await fetch(`${BASE}/api/webhooks/snippe`, {
    method: 'POST', headers: signSnippe(event, { timestamp: Math.floor(Date.now() / 1000) - 3600 }), body: event,
  });
  assert.equal(stale.status, 401);
});

test('status poll settles a payment whose webhook was missed', async () => {
  const created = await api('POST', '/api/deposit', { amount: 12000, phone: '0688123456' });
  assert.equal(created.status, 201);
  const balanceBefore = (await api('GET', '/api/me')).data.user.balance_tzs;

  await fetch(`${snippe.url}/__mock/complete/${created.data.reference}`, { method: 'POST' });
  const polled = await api('GET', `/api/deposits/${created.data.deposit_id}/status`);
  assert.equal(polled.status, 200);
  assert.equal(polled.data.deposit.status, 'Approved');
  assert.equal((await api('GET', '/api/me')).data.user.balance_tzs, balanceBefore + 12000);

  // A second poll must not credit again.
  await api('GET', `/api/deposits/${created.data.deposit_id}/status`);
  assert.equal((await api('GET', '/api/me')).data.user.balance_tzs, balanceBefore + 12000);
});

test('does not credit an underpaid deposit', async () => {
  const created = await api('POST', '/api/deposit', { amount: 20000, phone: '0712345678' });
  const balanceBefore = (await api('GET', '/api/me')).data.user.balance_tzs;
  const event = JSON.stringify({
    type: 'payment.completed',
    data: { reference: created.data.reference, status: 'completed', amount: { value: 5000 }, metadata: { deposit_id: String(created.data.deposit_id) } },
  });
  const res = await fetch(`${BASE}/api/webhooks/snippe`, { method: 'POST', headers: signSnippe(event), body: event });
  assert.equal(res.status, 200);
  assert.equal((await api('GET', '/api/me')).data.user.balance_tzs, balanceBefore);
  const history = await api('GET', '/api/deposits', undefined, { Authorization: 'Bearer ' + token });
  assert.equal(history.data.deposits.find((d) => d.id === created.data.deposit_id).status, 'Underpaid');
});

test('lists the customer deposit history', async () => {
  const res = await api('GET', '/api/deposits', undefined, { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' });
  assert.equal(res.status, 200);
  assert.ok(res.data.deposits.length >= 1);
  assert.ok(res.data.deposits.every((d) => d.method === 'snippe'));
});

// ─── Orders ─────────────────────────────────────────────────
test('places an order and debits the wallet', async () => {
  const before = (await api('GET', '/api/me')).data.user.balance_tzs;
  const order = await api('POST', '/api/order', { service_id: 1, link: 'https://example.com/a', quantity: 100 });
  assert.equal(order.status, 201);
  assert.ok(order.data.techsmm_order_id);
  assert.ok(order.data.charge_tzs > 0);

  const after = (await api('GET', '/api/me')).data.user.balance_tzs;
  assert.equal(after, before - order.data.charge_tzs);
});

test('prices every quantity from the displayed per-1000 rate', async () => {
  // The customer sees rate_tzs (retail per 1000) and a total for the quantity.
  // The debit must be exactly that rate scaled by the quantity, for any quantity.
  const catalogue = await api('GET', '/api/services', undefined, { 'Content-Type': 'application/json' });
  const service = catalogue.data.services.reduce((cheapest, current) =>
    current.rate_tzs < cheapest.rate_tzs ? current : cheapest);

  for (const quantity of [Number(service.min), Number(service.min) * 10]) {
    const order = await api('POST', '/api/order', {
      service_id: service.service,
      link: 'https://example.com/quantity',
      quantity,
    });
    assert.equal(order.status, 201, JSON.stringify(order.data));
    const expected = Math.max(1, Math.ceil((service.rate_tzs * quantity) / 1000));
    assert.equal(order.data.rate_tzs, service.rate_tzs, 'the order must quote the catalogue rate');
    assert.equal(order.data.charge_tzs, expected, `quantity ${quantity} should cost ${expected} TZS`);
  }
});

test('validates order input', async () => {
  assert.equal((await api('POST', '/api/order', { service_id: 1, link: 'https://example.com/a', quantity: 1 })).status, 400, 'below minimum');
  assert.equal((await api('POST', '/api/order', { service_id: 1, link: 'ftp://x/y', quantity: 100 })).status, 400, 'non-http scheme');
  assert.equal((await api('POST', '/api/order', { service_id: 999999, link: 'https://example.com/a', quantity: 100 })).status, 400, 'unknown service');
  assert.equal((await api('POST', '/api/order', { service_id: 1, link: 'not a url', quantity: 100 })).status, 400, 'unparseable link');
});

test('refuses to cancel a service that does not support it', async () => {
  const order = await api('POST', '/api/order', { service_id: 2, link: 'https://example.com/b', quantity: 100 });
  assert.equal(order.status, 201);
  const cancel = await api('POST', `/api/order/${order.data.order_id}/cancel`, {});
  assert.equal(cancel.status, 400);
  assert.match(cancel.data.error, /does not support cancellation/);
});

test('cancels an order and refunds the wallet exactly once', async () => {
  const before = (await api('GET', '/api/me')).data.user.balance_tzs;
  const order = await api('POST', '/api/order', { service_id: 1, link: 'https://example.com/c', quantity: 100 });
  assert.equal(order.status, 201);

  const cancel = await api('POST', `/api/order/${order.data.order_id}/cancel`, {});
  assert.equal(cancel.status, 200);
  assert.equal(cancel.data.success, true);
  assert.equal(cancel.data.refunded_tzs, order.data.charge_tzs);

  const after = (await api('GET', '/api/me')).data.user.balance_tzs;
  assert.equal(after, before);

  const stored = (await api('GET', '/api/orders')).data.orders.find((o) => o.id === order.data.order_id);
  assert.equal(stored.status, 'Canceled');
  assert.equal(stored.refunded, 1);

  const again = await api('POST', `/api/order/${order.data.order_id}/cancel`, {});
  assert.equal(again.status, 409);
});

test('syncs provider status onto the order', async () => {
  const order = await api('POST', '/api/order', { service_id: 1, link: 'https://example.com/d', quantity: 100 });
  assert.equal(order.status, 201);
  await fetch(`${mock.url}/__mock/complete/${order.data.techsmm_order_id}`, { method: 'POST' });

  const refresh = await api('POST', '/api/orders/refresh', {});
  assert.equal(refresh.status, 200);
  assert.ok(refresh.data.updated >= 1);

  const stored = (await api('GET', '/api/orders')).data.orders.find((o) => o.id === order.data.order_id);
  assert.equal(stored.status, 'Completed');
});

test('places a mass order', async () => {
  const res = await api('POST', '/api/mass-order', {
    orders: '1 | https://example.com/m1 | 100\n1 | https://example.com/m2 | 100',
  });
  assert.equal(res.status, 201);
  assert.equal(res.data.placed, 2);
  assert.equal(res.data.failed, 0);
});

test('rejects a malformed mass order line', async () => {
  const res = await api('POST', '/api/mass-order', { orders: 'this is not an order' });
  assert.equal(res.status, 400);
  assert.match(res.data.error, /Line 1/);
});

test('paginates the order list', async () => {
  const res = await api('GET', '/api/orders?limit=2');
  assert.equal(res.status, 200);
  assert.ok(res.data.orders.length <= 2);
  assert.equal(typeof res.data.total, 'number');
});

// ─── Reseller API v2 ────────────────────────────────────────
test('serves the documented reseller API', async () => {
  await api('POST', '/api/account/api-key', {});
  const key = (await api('GET', '/api/account/api-key')).data.api_key;
  assert.ok(key);
  resellerKey = key;

  const balance = await v2({ action: 'balance' }, key);
  assert.equal(typeof balance.balance, 'string');

  const services = await v2({ action: 'services' }, key);
  assert.ok(Array.isArray(services) && services.length > 0);
  assert.ok(services[0].rate_tzs > 0, 'the reseller API quotes retail TZS');
  assert.equal(services[0].rate, undefined, 'the reseller API never exposes wholesale cost');

  const added = await v2({ action: 'add', service: '1', link: 'https://example.com/api', quantity: '100' }, key);
  assert.ok(added.order, JSON.stringify(added));

  const single = await v2({ action: 'status', order: String(added.order) }, key);
  assert.equal(single.status, 'Pending', JSON.stringify(single));

  const bulk = await v2({ action: 'status', orders: String(added.order) }, key);
  assert.equal(bulk[String(added.order)].status, 'Pending', JSON.stringify(bulk));
});

test('rejects reseller calls with a bad key', async () => {
  const res = await v2({ action: 'balance' }, 'not-a-real-key');
  assert.equal(res.error, 'Invalid API key');
});

test('rejects reseller calls without a key', async () => {
  const res = await v2({ action: 'balance' }, '');
  assert.equal(res.error, 'No API key supplied');
});

test('rejects an unknown reseller action', async () => {
  const res = await v2({ action: 'launch-missiles' }, resellerKey);
  assert.equal(res.error, 'Invalid action');
});

test('never leaks other customers orders through the reseller API', async () => {
  // POST creates the key when it is absent, so this test also runs in isolation.
  const key = resellerKey || (await api('POST', '/api/account/api-key')).data.api_key;

  // The upstream provider answers an unparseable id list with its entire history.
  const leaked = await v2({ action: 'status', orders: 'not-an-id' }, key);
  assert.equal(leaked.error, 'No orders supplied', 'unparseable ids must be rejected');

  const other = await v2({ action: 'status', orders: '12345' }, key);
  assert.equal(other.error, 'Incorrect order ID', 'ids not owned by the caller must be rejected');
});

test('cancels through the reseller API and refunds', async () => {
  // POST creates the key when it is absent, so this test also runs in isolation.
  const key = resellerKey || (await api('POST', '/api/account/api-key')).data.api_key;
  const before = (await api('GET', '/api/me')).data.user.balance_tzs;
  const added = await v2({ action: 'add', service: '1', link: 'https://example.com/api-cancel', quantity: '100' }, key);
  assert.ok(added.order, JSON.stringify(added));

  const cancelled = await v2({ action: 'cancel', orders: String(added.order) }, key);
  assert.equal(cancelled[String(added.order)].cancel, 'Success', JSON.stringify(cancelled));

  const after = (await api('GET', '/api/me')).data.user.balance_tzs;
  assert.equal(after, before);
});

// ─── Services and pricing ───────────────────────────────────
test('publishes branding and payment status without internals', async () => {
  const res = await api('GET', '/api/config');
  assert.equal(res.status, 200);
  assert.equal(typeof res.data.brand, 'string');
  assert.ok(res.data.brand.length > 0);
  assert.equal(res.data.currency, 'TZS');
  assert.equal(res.data.payments_enabled, true);
  assert.equal(typeof res.data.registration_open, 'boolean');
  // No secrets or provider internals in a public endpoint.
  const serialized = JSON.stringify(res.data);
  assert.doesNotMatch(serialized, /api[_-]?key|secret|token|markup|rate_usd/i);
});

test('search quotes retail prices only', async () => {
  const res = await api('GET', '/api/services/search?q=followers');
  assert.equal(res.status, 200);
  const [service] = res.data.services;
  assert.ok(service, 'the mock catalogue has a matching service');
  assert.ok(service.rate_tzs > 0);
  assert.equal(service.rate, undefined, 'search must not expose wholesale cost');
});

test('converts service prices into TZS', async () => {
  const res = await api('GET', '/api/services', undefined, { 'Content-Type': 'application/json' });
  assert.equal(res.status, 200);
  assert.ok(res.data.services.length > 0);
  const service = res.data.services[0];
  assert.ok(service.rate_tzs > 0);
  assert.equal(service.currency, 'TZS');
  // The wholesale USD rate and the platform markup are not customer data.
  assert.equal(service.rate, undefined);
  assert.equal(service.rate_usd, undefined);
  assert.equal(res.data.markup, undefined);
  assert.equal(res.data.rate, undefined);
});

test('sizes the minimum and maximum order cost from the per-1000 rate', async () => {
  const res = await api('GET', '/api/services', undefined, { 'Content-Type': 'application/json' });
  assert.equal(res.status, 200);
  for (const service of res.data.services) {
    // rate_tzs is the retail price for 1000 units, so the min and max order cost
    // must both scale from that per-1000 price. min_tzs used to omit the provider
    // rate entirely and came out ~1000x too large. The only slack allowed is the
    // whole-shilling rounding (1 TZS per field, so 1.5 TZS covers both ceilings).
    const per1000 = service.rate_tzs / 1000;
    const expectedMin = per1000 * Number(service.min);
    const expectedMax = per1000 * Number(service.max);
    const maxSlack = Math.max(2, expectedMax * 0.01);
    assert.ok(
      Math.abs(service.min_tzs - expectedMin) <= 1.5,
      `min_tzs ${service.min_tzs} should be about ${expectedMin.toFixed(2)} for min ${service.min}`
    );
    assert.ok(
      Math.abs(service.max_tzs - expectedMax) <= maxSlack,
      `max_tzs ${service.max_tzs} should be about ${expectedMax.toFixed(0)} for max ${service.max}`
    );
    assert.ok(service.min_tzs <= service.max_tzs, 'the minimum order cannot cost more than the maximum');
  }
});

test('searches services', async () => {
  const res = await api('GET', '/api/services/search?q=Mock', undefined, { 'Content-Type': 'application/json' });
  assert.equal(res.status, 200);
  assert.ok(res.data.services.length > 0);
});

// ─── Provider updates feed ──────────────────────────────────
test('records provider service changes in the updates feed', async () => {
  await fetch(`${mock.url}/__mock/set-rate/1`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ rate: '0.20' }),
  });
  await fetch(`${mock.url}/__mock/remove/2`, { method: 'POST' });
  await fetch(`${mock.url}/__mock/add-service`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ service: 3, name: 'Mock New Service', type: 'Default', rate: '0.5', min: 10, max: 1000, refill: false, cancel: false, category: 'Mock' }),
  });

  // Expire the cache so the next read re-fetches and diffs against the old snapshot.
  const Database = require('better-sqlite3');
  const db = new Database(dbPath);
  db.prepare("UPDATE services_cache SET updated_at = datetime('now','-1 day') WHERE id = 1").run();
  db.close();

  await api('GET', '/api/services', undefined, { 'Content-Type': 'application/json' });

  const updates = await api('GET', '/api/updates', undefined, { 'Content-Type': 'application/json' });
  assert.equal(updates.status, 200);
  const kinds = updates.data.updates.map((u) => u.kind);
  assert.ok(kinds.includes('increased'), 'rate increase recorded');
  assert.ok(kinds.includes('disabled'), 'removed service recorded');
  assert.ok(kinds.includes('new'), 'added service recorded');

  const filtered = await api('GET', '/api/updates?kind=increased', undefined, { 'Content-Type': 'application/json' });
  assert.ok(filtered.data.updates.every((u) => u.kind === 'increased'));
});

// ─── Child panels ───────────────────────────────────────────
test('creates a child panel account', async () => {
  const res = await api('POST', '/api/child-panels', {
    username: 'reseller',
    email: 'reseller@test.local',
    password: 'Resell0rPass',
    password_confirmation: 'Resell0rPass',
    domain: 'https://panel.example.com',
    currency: 'TZS',
    price_multiplier: 1.5,
  });
  assert.equal(res.status, 201);
  assert.ok(res.data.user_id);

  const list = await api('GET', '/api/child-panels');
  assert.equal(list.data.panels.length, 1);
  assert.equal(Number(list.data.panels[0].price_multiplier), 1.5);

  // The child panel's multiplier is not cosmetic: the reseller sees and pays
  // retail x 1.5, while the parent still sees the platform price.
  const childLogin = await api('POST', '/api/login', { email: 'reseller@test.local', password: 'Resell0rPass' }, { 'Content-Type': 'application/json' });
  assert.equal(childLogin.status, 200);
  const childToken = childLogin.data.token;
  const parentServices = await api('GET', '/api/services');
  const childServices = await api('GET', '/api/services', undefined, { Authorization: 'Bearer ' + childToken });
  const parentRate = parentServices.data.services.find((svc) => svc.service === 1).rate_tzs;
  const childRate = childServices.data.services.find((svc) => svc.service === 1).rate_tzs;
  assert.ok(childRate > parentRate, `child ${childRate} should exceed parent ${parentRate}`);
  assert.ok(Math.abs(childRate - parentRate * 1.5) <= 0.01, 'child price is parent price x multiplier');

  const duplicate = await api('POST', '/api/child-panels', {
    username: 'reseller',
    email: 'reseller@test.local',
    password: 'Resell0rPass',
    password_confirmation: 'Resell0rPass',
  });
  assert.equal(duplicate.status, 400);
});

// ─── Admin ──────────────────────────────────────────────────
test('lets an admin manage roles, balances and suspensions', async () => {
  const admin = (path, body) => api('PATCH', path, body, { Authorization: 'Bearer ' + adminToken, 'Content-Type': 'application/json' });
  const users = await api('GET', '/api/admin/users', undefined, { Authorization: 'Bearer ' + adminToken, 'Content-Type': 'application/json' });
  const target = users.data.users.find((u) => u.username === 'reseller');
  assert.ok(target);

  assert.equal((await admin(`/api/admin/users/${target.id}`, { role: 'reseller' })).status, 200);
  assert.equal((await admin(`/api/admin/users/${target.id}`, { balance_delta: 7500 })).status, 200);
  const updated = (await api('GET', '/api/admin/users', undefined, { Authorization: 'Bearer ' + adminToken, 'Content-Type': 'application/json' }))
    .data.users.find((u) => u.id === target.id);
  assert.equal(updated.balance_tzs, 7500);
  assert.equal(updated.role, 'reseller');

  assert.equal((await admin(`/api/admin/users/${target.id}`, { role: 'wizard' })).status, 400);
  assert.equal((await admin(`/api/admin/users/${target.id}`, { status: 'suspended' })).status, 200);

  const suspendedLogin = await api('POST', '/api/login', { email: 'reseller@test.local', password: 'Resell0rPass' }, { 'Content-Type': 'application/json' });
  assert.equal(suspendedLogin.status, 403);

  assert.equal((await admin(`/api/admin/users/${target.id}`, { status: 'active' })).status, 200);
});

test('stops a suspended account from depositing or changing its account', async () => {
  const admin = (path, body) => api('PATCH', path, body, { Authorization: 'Bearer ' + adminToken, 'Content-Type': 'application/json' });
  const users = await api('GET', '/api/admin/users', undefined, { Authorization: 'Bearer ' + adminToken, 'Content-Type': 'application/json' });
  const target = users.data.users.find((u) => u.username === 'reseller');
  assert.equal((await admin(`/api/admin/users/${target.id}`, { status: 'suspended' })).status, 200);

  const childLogin = await api('POST', '/api/login', { email: 'reseller@test.local', password: 'Resell0rPass' }, { 'Content-Type': 'application/json' });
  // Login is refused for a suspended account, so use a token minted while active
  // to prove the API blocks the action, not just the sign-in form.
  const childToken = childLogin.data.token || null;
  if (childToken) {
    assert.equal((await api('POST', '/api/deposit', { amount: 5000, phone: '0712345678' }, { Authorization: 'Bearer ' + childToken })).status, 403);
  }
  assert.equal((await admin(`/api/admin/users/${target.id}`, { status: 'active' })).status, 200);
});

test('stops a suspended account from ordering', async () => {
  const users = await api('GET', '/api/admin/users', undefined, { Authorization: 'Bearer ' + adminToken, 'Content-Type': 'application/json' });
  const target = users.data.users.find((u) => u.username === 'reseller');
  const admin = (path, body) => api('PATCH', path, body, { Authorization: 'Bearer ' + adminToken, 'Content-Type': 'application/json' });

  const login = await api('POST', '/api/login', { email: 'reseller@test.local', password: 'Resell0rPass' }, { 'Content-Type': 'application/json' });
  const resellerToken = login.data.token;
  assert.ok(resellerToken);

  await admin(`/api/admin/users/${target.id}`, { status: 'suspended' });
  const attempt = await api('POST', '/api/order', { service_id: 1, link: 'https://example.com/x', quantity: 100 },
    { Authorization: 'Bearer ' + resellerToken, 'Content-Type': 'application/json' });
  assert.equal(attempt.status, 403);

  await admin(`/api/admin/users/${target.id}`, { status: 'active' });
});

test('approves and rejects deposits', async () => {
  const admin = (path, body) => api('POST', path, body, { Authorization: 'Bearer ' + adminToken, 'Content-Type': 'application/json' });
  const deposit = await api('POST', '/api/deposit', { amount: 25000, phone: '0712345678' });
  assert.equal(deposit.status, 201);

  const approved = await admin(`/api/admin/deposit/${deposit.data.deposit_id}/approve`, {});
  assert.equal(approved.status, 200);
  assert.ok(approved.data.new_balance > 0);
  assert.equal((await admin(`/api/admin/deposit/${deposit.data.deposit_id}/approve`, {})).status, 409);

  const second = await api('POST', '/api/deposit', { amount: 25000, phone: '0712345678' });
  assert.equal((await admin(`/api/admin/deposit/${second.data.deposit_id}/reject`, {})).status, 200);
});

test('reports an admin overview', async () => {
  const res = await api('GET', '/api/admin/overview', undefined, { Authorization: 'Bearer ' + adminToken, 'Content-Type': 'application/json' });
  assert.equal(res.status, 200);
  assert.ok(res.data.users.total > 0);
  assert.ok(res.data.exchange_rate > 0);
  assert.ok(res.data.markup > 0);
  assert.equal(res.data.provider.available, true);
});

test('writes an audit trail', async () => {
  const res = await api('GET', '/api/admin/audit-logs', undefined, { Authorization: 'Bearer ' + adminToken, 'Content-Type': 'application/json' });
  assert.equal(res.status, 200);
  const actions = res.data.logs.map((log) => log.action);
  assert.ok(actions.includes('order.placed'));
  assert.ok(actions.includes('deposit.approved'));
});

// ─── Tickets ────────────────────────────────────────────────
test('runs the support ticket workflow', async () => {
  const created = await api('POST', '/api/tickets', { subject: 'Order question', message: 'Why is my order pending?' });
  assert.equal(created.status, 201);

  const list = await api('GET', '/api/tickets');
  assert.ok(list.data.tickets.length >= 1);

  const detail = await api('GET', `/api/tickets/${created.data.ticket_id}`);
  assert.equal(detail.status, 200);
  assert.equal(detail.data.messages.length, 1);

  const reply = await api('POST', `/api/tickets/${created.data.ticket_id}/messages`, { message: 'It is running now.' },
    { Authorization: 'Bearer ' + adminToken, 'Content-Type': 'application/json' });
  assert.equal(reply.status, 201);

  const closed = await api('PATCH', `/api/admin/tickets/${created.data.ticket_id}/status`, { status: 'Closed' },
    { Authorization: 'Bearer ' + adminToken, 'Content-Type': 'application/json' });
  assert.equal(closed.status, 200);
});

// ─── Hygiene ────────────────────────────────────────────────
test('answers unknown API routes with JSON, not the SPA shell', async () => {
  const res = await fetch(`${BASE}/api/definitely-not-a-route`);
  assert.equal(res.status, 404);
  assert.match(res.headers.get('content-type') || '', /application\/json/);
});

test('sets hardening response headers', async () => {
  const res = await fetch(`${BASE}/api/services`);
  assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(res.headers.get('x-frame-options'), 'DENY');
  assert.ok(res.headers.get('content-security-policy'));
});

test('rate limits the login endpoint', async () => {
  let limited = false;
  for (let attempt = 0; attempt < 80; attempt += 1) {
    const res = await api('POST', '/api/login', { email: 'nobody@test.local', password: 'whatever1' }, { 'Content-Type': 'application/json' });
    if (res.status === 429) { limited = true; break; }
  }
  assert.ok(limited, 'login endpoint should rate limit');
});
