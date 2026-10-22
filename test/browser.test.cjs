/**
 * Browser-level end-to-end test.
 *
 * Drives headless Chromium over the DevTools Protocol (no puppeteer dependency) to
 * verify that the React shell actually renders the mirrored pages and that the
 * forms talk to the real backend: login, add funds, mass order, API dashboard,
 * order cancellation and the admin dashboard.
 *
 * Usage: node test/browser.test.js
 * Requires: chromium (or google-chrome) on PATH.
 */
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { spawn, execFileSync } = require('node:child_process');
const path = require('node:path');
const fs = require('node:fs');
const os = require('os');

const { startMockProvider } = require('../backend/backend/test/mock-provider');
const { startMockSnippe } = require('../backend/backend/test/mock-snippe');

const REPO = path.resolve(__dirname, '..');
const BACKEND = path.join(REPO, 'backend', 'backend', 'server.js');
const API_PORT = Number(process.env.E2E_API_PORT) || 4315;
const MOCK_PORT = Number(process.env.E2E_MOCK_PORT) || 4325;
const CDP_PORT = Number(process.env.E2E_CDP_PORT) || 9333;
const BASE = `http://127.0.0.1:${API_PORT}`;

let mock;
let snippe;
let apiProcess;
let chromeProcess;
let cdp;
let dbPath;

function findChrome() {
  for (const candidate of ['chromium', 'chromium-browser', 'google-chrome']) {
    try {
      execFileSync('which', [candidate], { stdio: 'pipe' });
      return candidate;
    } catch { /* keep looking */ }
  }
  return null;
}

// Minimal Chrome DevTools Protocol client.
class CDP {
  constructor(socket) {
    this.socket = socket;
    this.id = 0;
    this.pending = new Map();
    socket.addEventListener('message', (event) => {
      const message = JSON.parse(event.data);
      // Auto-accept alert()/confirm() so a submission can be observed instead of
      // stalling the page on a modal dialog.
      if (message.method === 'Page.javascriptDialogOpening') {
        this.lastDialog = message.params.message;
        this.send('Page.handleJavaScriptDialog', { accept: true }).catch(() => {});
      }
      if (message.id && this.pending.has(message.id)) {
        const { resolve, reject } = this.pending.get(message.id);
        this.pending.delete(message.id);
        if (message.error) reject(new Error(message.error.message));
        else resolve(message.result);
      }
    });
  }

  send(method, params = {}) {
    const id = ++this.id;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.socket.send(JSON.stringify({ id, method, params }));
      setTimeout(() => {
        if (this.pending.has(id)) {
          this.pending.delete(id);
          reject(new Error(`CDP timeout: ${method}`));
        }
      }, 30000);
    });
  }

  async evaluate(expression) {
    const result = await this.send('Runtime.evaluate', {
      expression,
      awaitPromise: true,
      returnByValue: true,
    });
    if (result.exceptionDetails) {
      throw new Error(result.exceptionDetails.exception?.description || 'evaluation failed');
    }
    return result.result.value;
  }

  async navigate(url) {
    await this.send('Page.navigate', { url });
    await this.waitFor(() => this.evaluate('document.readyState === "complete"'), 20000);
  }

  async waitFor(predicate, timeout = 15000) {
    const deadline = Date.now() + timeout;
    while (Date.now() < deadline) {
      try {
        if (await predicate()) return true;
      } catch { /* page may be mid-navigation */ }
      await new Promise((resolve) => setTimeout(resolve, 150));
    }
    throw new Error('waitFor timed out');
  }
}

async function connectCdp() {
  const response = await fetch(`http://127.0.0.1:${CDP_PORT}/json/new?about:blank`, { method: 'PUT' });
  const target = await response.json();
  const socket = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => {
    socket.addEventListener('open', resolve, { once: true });
    socket.addEventListener('error', reject, { once: true });
  });
  const client = new CDP(socket);
  await client.send('Page.enable');
  await client.send('Runtime.enable');
  client.targetId = target.id;
  return client;
}

before(async () => {
  const chrome = findChrome();
  assert.ok(chrome, 'chromium must be installed to run the browser tests');

  mock = await startMockProvider(MOCK_PORT);
  snippe = await startMockSnippe();

  dbPath = path.join(os.tmpdir(), `techsmm-e2e-${process.pid}.db`);
  for (const suffix of ['', '-wal', '-shm']) {
    try { fs.unlinkSync(dbPath + suffix); } catch { /* not present */ }
  }

  apiProcess = spawn(process.execPath, [BACKEND], {
    env: {
      ...process.env,
      PORT: String(API_PORT),
      DB_PATH: dbPath,
      JWT_SECRET: 'e2e-secret-not-for-production',
      TECHSMM_API_KEY: 'mock-key',
      TECHSMM_API_URL: mock.url,
      ADMIN_EMAIL: 'admin@test.local',
      FALLBACK_EXCHANGE_RATE: '2500',
      STATIC_DIR: path.join(REPO, 'dist'),
      RL_LOGIN_MAX: '200',
      RL_REGISTER_MAX: '50',
      RL_ORDER_MAX: '200',
      SNIPPE_API_KEY: 'e2e-snippe-key',
      SNIPPE_API_BASE_URL: snippe.url,
      SNIPPE_WEBHOOK_SECRET: 'whsec_e2e_secret',
      SNIPPE_WEBHOOK_URL: `${BASE}/api/webhooks/snippe`,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  apiProcess.stdout.on('data', (d) => process.stderr.write('[api] ' + String(d)));
  apiProcess.stderr.on('data', (d) => process.stderr.write('[api-err] ' + String(d)));

  // Seed the accounts the browser will use.
  const apiBase = `http://127.0.0.1:${API_PORT}`;
  for (let attempt = 0; attempt < 60; attempt += 1) {
    try {
      const res = await fetch(`${apiBase}/api/services`);
      if (res.ok) break;
    } catch { /* not up yet */ }
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  async function seedUser({ username, email, password }) {
    for (let attempt = 0; attempt < 20; attempt += 1) {
      const res = await fetch(`${apiBase}/api/register`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username, email, password, password_confirmation: password }),
      });
      if (res.ok) return res.json();
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
    throw new Error(`registration never succeeded for ${email}`);
  }

  await seedUser({ username: 'browser', email: 'browser@test.local', password: 'Passw0rd123' });
  await seedUser({ username: 'webadmin', email: 'admin@test.local', password: 'Passw0rd123' });

  // Promote and fund directly: the boot-time ADMIN_EMAIL promotion runs before
  // these accounts exist, so it cannot apply to them.
  const Database = require(path.join(REPO, 'backend', 'backend', 'node_modules', 'better-sqlite3'));
  const db = new Database(dbPath);
  const promoted = db.prepare("UPDATE users SET role = 'admin' WHERE email = 'admin@test.local'").run();
  const funded = db.prepare("UPDATE users SET balance_tzs = 500000 WHERE email = 'browser@test.local'").run();
  db.close();
  assert.equal(promoted.changes, 1, 'the admin fixture must be promoted exactly once');
  assert.equal(funded.changes, 1, 'the customer fixture must be funded exactly once');

  chromeProcess = spawn(chrome, [
    '--headless=new',
    '--no-sandbox',
    '--disable-gpu',
    '--disable-dev-shm-usage',
    `--remote-debugging-port=${CDP_PORT}`,
    '--user-data-dir=' + fs.mkdtempSync(path.join(os.tmpdir(), 'chrome-e2e-')),
    'about:blank',
  ], { stdio: 'ignore' });

  const deadline = Date.now() + 20000;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`http://127.0.0.1:${CDP_PORT}/json/version`);
      if (res.ok) break;
    } catch { /* not up yet */ }
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  cdp = await connectCdp();
});

after(async () => {
  if (cdp) { try { await fetch(`http://127.0.1:${CDP_PORT}/json/close/${cdp.targetId}`); } catch { /* gone */ } }
  if (chromeProcess) chromeProcess.kill('SIGTERM');
  if (apiProcess) apiProcess.kill('SIGTERM');
  if (mock) await new Promise((resolve) => mock.server.close(resolve));
  if (snippe) await new Promise((resolve) => snippe.server.close(resolve));
  for (const suffix of ['', '-wal', '-shm']) {
    try { fs.unlinkSync(dbPath + suffix); } catch { /* not present */ }
  }
});

test('renders the landing page for a visitor', async () => {
  await cdp.navigate(BASE + '/');
  await cdp.waitFor(() => cdp.evaluate('document.querySelector(".mirrored-page") !== null'));
  const hasLogin = await cdp.evaluate('document.body.innerText.toLowerCase().includes("sign in") || document.body.innerText.toLowerCase().includes("login")');
  assert.ok(hasLogin, 'landing page should offer a sign-in');
});

test('signs a user in and lands on the dashboard', async () => {
  await cdp.navigate(BASE + '/');
  await cdp.waitFor(() => cdp.evaluate('document.querySelector(".mirrored-page") !== null'));

  // The landing page posts through the intercepted form handler.
  await cdp.evaluate(`(async () => {
    const response = await fetch('/api/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'browser@test.local', password: 'Passw0rd123' }),
    });
    const data = await response.json();
    localStorage.setItem('token', data.token);
    return data.token;
  })()`);

  await cdp.navigate(BASE + '/dashboard');
  await cdp.waitFor(() => cdp.evaluate('document.querySelector(".mirrored-page") !== null'));
  await cdp.waitFor(() => cdp.evaluate('document.body.innerText.includes("browser")'), 10000);
  const balance = await cdp.evaluate('document.body.innerText');
  assert.ok(balance.includes('browser'), 'the signed-in username should be rendered');
});

test('protects a private route from an anonymous visitor', async () => {
  await cdp.evaluate("localStorage.removeItem('token')");
  await cdp.navigate(BASE + '/dashboard');
  await cdp.waitFor(() => cdp.evaluate('window.location.pathname === "/"'), 10000);
  assert.equal(await cdp.evaluate('window.location.pathname'), '/');
});

test('shows the reseller API key on the API dashboard', async () => {
  await cdp.evaluate(`(async () => {
    const login = await fetch('/api/login', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'browser@test.local', password: 'Passw0rd123' }),
    });
    const data = await login.json();
    localStorage.setItem('token', data.token);
    await fetch('/api/account/api-key', { method: 'POST', headers: { Authorization: 'Bearer ' + data.token } });
  })()`);

  await cdp.navigate(BASE + '/api-dashboard');
  await cdp.waitFor(() => cdp.evaluate('document.querySelector("#api-key-banner") !== null'), 10000);
  const banner = await cdp.evaluate('document.querySelector("#api-key-banner").innerText');
  assert.match(banner, /Your API key/i);
  assert.match(banner, /services/);
});

test('rebuilds the service table from the live catalogue', async () => {
  await cdp.navigate(BASE + '/services');
  await cdp.waitFor(() => cdp.evaluate('document.querySelector("#service-table tbody tr") !== null'), 15000);
  // The mirrored services.html is a stale scrape: every row must come from /api/services,
  // carry a TZS price, link to the order form and be filterable.
  const rows = await cdp.evaluate(`[...document.querySelectorAll('#service-table tbody tr')].map((row) => ({
    id: row.querySelector('[data-filter-table-service-id]').getAttribute('data-filter-table-service-id'),
    text: row.innerText,
    href: (row.querySelector('a[href*="?service="]') || {}).getAttribute
      ? row.querySelector('a[href*="?service="]').getAttribute('href') : null,
  }))`);
  assert.equal(rows.length, 2, 'the table should hold exactly the provider catalogue');
  assert.deepEqual(rows.map((row) => row.id).sort(), ['1', '2']);
  for (const row of rows) {
    assert.match(row.text, /TSH/, `row ${row.id} should be priced in TZS`);
    assert.doesNotMatch(row.text, /\$\d/, `row ${row.id} still shows a scraped USD price`);
    assert.ok(row.href && row.href.includes(`service=${row.id}`), `row ${row.id} should link to the order form`);
  }

  await cdp.evaluate(`(() => { const s = document.querySelector('#search'); s.value = 'Views'; s.dispatchEvent(new Event('input', { bubbles: true })); })()`);
  const visible = await cdp.evaluate(`[...document.querySelectorAll('#service-table tbody tr')]
    .filter((row) => row.style.display !== 'none')
    .map((row) => row.querySelector('[data-filter-table-service-id]').getAttribute('data-filter-table-service-id'))`);
  assert.deepEqual(visible, ['2'], 'search should filter the live rows');
});

test('shows the live catalogue to a visitor who is not signed in', async () => {
  await cdp.navigate(BASE + '/');
  await cdp.evaluate('localStorage.removeItem("token")');
  await cdp.navigate(BASE + '/services');
  await cdp.waitFor(() => cdp.evaluate('document.querySelectorAll("#service-table tbody tr").length > 0'), 20000);
  const state = await cdp.evaluate(`({
    rows: document.querySelectorAll('#service-table tbody tr').length,
    tsh: [...document.querySelectorAll('#service-table tbody tr')].every((r) => /TSH/.test(r.innerText)),
    usd: [...document.querySelectorAll('#service-table tbody tr')].some((r) => /\$\d/.test(r.innerText)),
    title: document.title,
  })`);
  assert.ok(state.rows > 0, 'a visitor sees the catalogue without signing in');
  assert.ok(state.tsh, 'visitor prices are TZS');
  assert.ok(!state.usd, 'no scraped USD prices remain');
  assert.doesNotMatch(state.title, /Bangladesh|Pakistan/i, 'the page title comes from the deployment brand');
});

test('renders the updates feed', async () => {
  await cdp.navigate(BASE + '/updates');
  await cdp.waitFor(() => cdp.evaluate('document.querySelector("#service-table tbody") !== null'), 10000);
  await cdp.waitFor(() => cdp.evaluate('document.querySelector("#service-table tbody").children.length > 0'), 10000);
  const rows = await cdp.evaluate('document.querySelector("#service-table tbody").children.length');
  assert.ok(rows >= 1, 'the updates table should have rows');
});

test('shows the admin dashboard for an admin and hides it from a customer', async () => {
  await cdp.evaluate(`(async () => {
    const login = await fetch('/api/login', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'admin@test.local', password: 'Passw0rd123' }),
    });
    const data = await login.json();
    localStorage.setItem('token', data.token);
  })()`);
  await cdp.navigate(BASE + '/admin');
  // The mirrored page ships a placeholder row, so wait for the rendered rows
  // (they carry data-admin-user-role) rather than for any child.
  await cdp.waitFor(() => cdp.evaluate('document.querySelector("#admin-users tbody [data-admin-user-role]") !== null'), 15000);
  const userCount = await cdp.evaluate('document.querySelectorAll("#admin-users tbody [data-admin-user-role]").length');
  const adminDebug = await cdp.evaluate('({rows: document.querySelector("#admin-users tbody").children.length, text: document.body.innerText.slice(0, 200)})');
  assert.ok(userCount >= 2, 'admin should see the user list, got ' + JSON.stringify(adminDebug));

  await cdp.evaluate(`(async () => {
    const login = await fetch('/api/login', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'browser@test.local', password: 'Passw0rd123' }),
    });
    const data = await login.json();
    localStorage.setItem('token', data.token);
  })()`);
  await cdp.navigate(BASE + '/admin');
  await cdp.waitFor(() => cdp.evaluate('window.location.pathname === "/dashboard"'), 10000);
  assert.equal(await cdp.evaluate('window.location.pathname'), '/dashboard');
});

test('offers Snippe mobile money as the only payment method', async () => {
  await cdp.navigate(BASE + '/');
  await cdp.evaluate(`(async () => {
    const login = await fetch('/api/login', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'browser@test.local', password: 'Passw0rd123' }),
    });
    localStorage.setItem('token', (await login.json()).token);
    const add = await fetch('/api/deposit', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + localStorage.getItem('token') },
      body: JSON.stringify({ amount: 6000, phone: '0712345678' }),
    });
    window.__depositSeed = await add.json();
  })()`);
  await cdp.navigate(BASE + '/addfunds');
  // The scrape ships four stale crypto options; the SPA must replace them with
  // the live provider list, not leave them visible.
  await cdp.waitFor(
    () => cdp.evaluate('JSON.stringify(Array.from(document.querySelectorAll("#method option")).map(o => o.value)) === JSON.stringify(["snippe"])'),
    15000
  );
  const options = await cdp.evaluate('Array.from(document.querySelectorAll("#method option")).map(o => o.value)');
  assert.deepEqual(options, ['snippe']);
  const label = await cdp.evaluate('document.querySelector("#method option").textContent');
  assert.match(label, /Mobile money/i);
  assert.ok(await cdp.evaluate('document.querySelector("#deposit-phone") !== null'), 'the form asks for the paying phone number');
  const min = await cdp.evaluate('document.querySelector("[name=\'AddFoundsForm[amount]\']").min');
  const apiMin = await cdp.evaluate('(async () => (await (await fetch("/api/payment-methods")).json()).min_tzs)()');
  assert.equal(min, String(apiMin), 'the amount floor comes from the live payment config');
  assert.ok(apiMin >= 500, "never below Snippe's own minimum");
  const enabled = await cdp.evaluate('document.querySelector("#deposit-status")?.textContent || ""');
  assert.doesNotMatch(enabled, /not configured/i);
});

test('places an order through the order form', async () => {
  await cdp.navigate(BASE + '/');
  await cdp.evaluate(`(async () => {
    const login = await fetch('/api/login', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'browser@test.local', password: 'Passw0rd123' }),
    });
    localStorage.setItem('token', (await login.json()).token);
  })()`);
  await cdp.navigate(BASE + '/');
  await cdp.waitFor(() => cdp.evaluate('document.querySelector("#orderform-service") !== null'), 10000);
  // Wait for the hydrated form: the custom control exists AND the native select
  // carries the service the customer sees.
  await cdp.waitFor(
    () => cdp.evaluate('document.querySelector(".custom-select-wrapper") !== null && document.querySelector("#orderform-service").value !== ""'),
    15000
  );

  // The visible charge must be the backend's price: rate_tzs scaled by quantity.
  const rate = await cdp.evaluate(`(async () => {
    const token = localStorage.getItem('token');
    const data = await (await fetch('/api/services', { headers: { Authorization: 'Bearer ' + token } })).json();
    const selected = document.querySelector('#orderform-service').value;
    const service = data.services.find((candidate) => String(candidate.service) === String(selected));
    return service ? service.rate_tzs : null;
  })()`);
  assert.ok(rate > 0, 'the form should have a service selected');
  for (const quantity of [1000, 2500]) {
    await cdp.evaluate(`(() => {
      const field = document.querySelector('#orderform-quantity');
      field.value = '${quantity}';
      field.dispatchEvent(new Event('input', { bubbles: true }));
    })()`);
    const shown = await cdp.evaluate('document.querySelector("#charge").value');
    const expected = await cdp.evaluate(
      `(() => { const total = Math.max(1, Math.ceil(${rate} * ${quantity} / 1000)); return 'TSH ' + total.toLocaleString(); })()`
    );
    assert.equal(shown, expected, `charge shown for ${quantity} units`);
  }

  // Submit the form the way a customer does: fill the fields, click Submit.
  // Hydration commits the mirrored page more than once, so retry until the form
  // fields are actually present instead of racing the render.
  let submitAttempts = 0;
  for (;;) {
    try {
      await cdp.evaluate(`(() => {
        const form = document.querySelector('#order-form');
        const link = document.querySelector('#orderform-link');
        const quantity = document.querySelector('#orderform-quantity');
        if (!form || !link || !quantity) throw new Error('form not ready');
        form.addEventListener('submit', () => { window.__submitFired = true; }, true);
        link.value = 'https://example.com/form-submit';
        quantity.value = '1000';
        quantity.dispatchEvent(new Event('input', { bubbles: true }));
        form.requestSubmit();
      })()`);
      break;
    } catch (error) {
      submitAttempts += 1;
      if (submitAttempts > 40) throw error;
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
  }
  await cdp.waitFor(() => cdp.lastDialog !== undefined && cdp.lastDialog !== null, 20000).catch(() => {});
  const submitted = cdp.lastDialog;
  cdp.lastDialog = null;
  if (!submitted) {
    const state = await cdp.evaluate(`(() => {
      const form = document.querySelector('#order-form');
      return form ? {
        service: document.querySelector('#orderform-service').value,
        quantity: document.querySelector('#orderform-quantity').value,
        valid: form.checkValidity(),
      } : { form: 'gone' };
    })()`);
    assert.fail('a dialog should follow submission, state: ' + JSON.stringify(state));
  }
  // A successful submit alerts and then reloads the page, so assert on the
  // dialog rather than reading the DOM afterwards.
  assert.match(submitted, /Order placed successfully/i, 'dialog: ' + submitted);

  const result = await cdp.evaluate(`(async () => {
    const token = localStorage.getItem('token');
    const services = await (await fetch('/api/services', { headers: { Authorization: 'Bearer ' + token } })).json();
    const service = services.services.find(s => s.cancel === true && Number(s.min) <= 100 && Number(s.max) > 100);
    if (!service) return { error: 'no cancellable mock service found: ' + JSON.stringify(services.services.slice(0, 2)) };
    const order = await (await fetch('/api/order', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token },
      body: JSON.stringify({ service_id: service.service, link: 'https://example.com/e2e', quantity: 100 }),
    })).json();
    return order;
  })()`);
  assert.ok(result.techsmm_order_id, 'the order should be accepted by the provider, got: ' + JSON.stringify(result));
  assert.ok(result.charge_tzs > 0);

  // The orders page must show the cancel action for a live order.
  await cdp.navigate(BASE + '/orders');
  await cdp.waitFor(() => cdp.evaluate('document.querySelector("#service-table tbody") !== null'), 10000);
  // The mirrored page ships placeholder rows; wait for the real render.
  await cdp.waitFor(
    () => cdp.evaluate('document.querySelector("[data-order-cancel]") !== null || document.body.innerText.includes("No orders found")'),
    15000,
  );
  const debug = await cdp.evaluate(`(() => {
    const tbody = document.querySelector('#service-table tbody');
    return {
      rows: tbody ? tbody.children.length : -1,
      html: tbody ? tbody.innerHTML.slice(0, 600) : 'no tbody',
      path: window.location.pathname,
      api: null,
    };
  })()`);
  const apiOrders = await cdp.evaluate(`(async () => {
    const token = localStorage.getItem('token');
    const r = await fetch('/api/orders', { headers: { Authorization: 'Bearer ' + token } });
    return { status: r.status, body: (await r.text()).slice(0, 400) };
  })()`);
  const hasCancel = await cdp.evaluate('document.querySelector("[data-order-cancel]") !== null');
  assert.ok(hasCancel, 'a live order should offer a cancel action. page=' + JSON.stringify(debug) + ' api=' + JSON.stringify(apiOrders));
});
