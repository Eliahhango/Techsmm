/**
 * Mock Snippe payments API.
 *
 * Mirrors the shapes documented at docs.snippe.sh so the deposit path can be
 * tested without moving real money:
 *
 *   POST /v1/payments            -> { status, code, data: { reference, status: "pending", payment_url } }
 *   GET  /v1/payments/:reference -> the same envelope with the current status
 *
 * `/__mock/*` routes are test-only controls (requests log, mark paid, force failure).
 */
const express = require('express');

function createMockSnippe() {
  const app = express();
  app.use(express.json());

  const state = {
    nextReference: 1,
    payments: new Map(),
    requests: [],
    failNext: false,
  };

  app.use((req, res, next) => {
    if (!req.path.startsWith('/__mock/')) {
      state.requests.push({ method: req.method, path: req.path, headers: req.headers, body: req.body });
    }
    next();
  });

  app.post('/v1/payments', (req, res) => {
    if (state.failNext) {
      state.failNext = false;
      return res.status(400).json({ status: 'error', code: 400, message: 'Insufficient funds in test account' });
    }
    const body = req.body || {};
    if (!body.payment_type || !body.details || !Number.isFinite(Number(body.details.amount))) {
      return res.status(422).json({ status: 'error', code: 422, message: 'payment_type and details.amount are required' });
    }
    if (body.details.currency !== 'TZS') {
      return res.status(422).json({ status: 'error', code: 422, message: 'currency must be TZS' });
    }
    if (Number(body.details.amount) < 500) {
      return res.status(422).json({ status: 'error', code: 422, message: 'amount is below the minimum' });
    }
    const reference = `SNP-TEST-${String(state.nextReference++).padStart(6, '0')}`;
    state.payments.set(reference, {
      reference,
      status: 'pending',
      amount: { value: Number(body.details.amount), currency: 'TZS' },
      phone_number: body.phone_number || null,
      metadata: body.metadata || {},
      payment_url: `https://checkout.snippe.test/pay/${reference}`,
    });
    res.status(201).json({
      status: 'success',
      code: 201,
      data: {
        reference,
        status: 'pending',
        payment_url: `https://checkout.snippe.test/pay/${reference}`,
        amount: { value: Number(body.details.amount), currency: 'TZS' },
      },
    });
  });

  app.get('/v1/payments/:reference', (req, res) => {
    const payment = state.payments.get(req.params.reference);
    if (!payment) return res.status(404).json({ status: 'error', code: 404, message: 'Payment not found' });
    res.json({
      status: 'success',
      code: 200,
      data: {
        reference: payment.reference,
        status: payment.status,
        amount: payment.amount,
        phone_number: payment.phone_number,
        metadata: payment.metadata,
      },
    });
  });

  // ── test controls ──
  app.get('/__mock/requests', (req, res) => res.json(state.requests));
  app.get('/__mock/payments', (req, res) => res.json(Object.fromEntries(state.payments)));
  app.post('/__mock/complete/:reference', (req, res) => {
    const payment = state.payments.get(req.params.reference);
    if (!payment) return res.status(404).json({ error: 'unknown reference' });
    payment.status = 'completed';
    if (req.body && Number.isFinite(Number(req.body.amount))) payment.amount.value = Number(req.body.amount);
    res.json({ ok: true, payment });
  });
  app.post('/__mock/fail-next', (req, res) => {
    state.failNext = true;
    res.json({ ok: true });
  });

  return { app, state };
}

function startMockSnippe(port = 0) {
  const { app, state } = createMockSnippe();
  return new Promise((resolve) => {
    const server = app.listen(port, '127.0.0.1', () => {
      resolve({ server, state, url: `http://127.0.0.1:${server.address().port}` });
    });
  });
}

module.exports = { createMockSnippe, startMockSnippe };
