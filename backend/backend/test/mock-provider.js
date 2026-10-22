/**
 * Mock TechSMM provider.
 *
 * The real provider is a shared, paid account, so the end-to-end money paths
 * (place order -> debit -> cancel -> refund) cannot be exercised against it in a
 * repeatable way. This mock implements the exact response shapes the live
 * provider returns, quirks included:
 *
 *   status &order=X   -> flat { charge, start_count, status, remains, currency }
 *   status &orders=X  -> { "X": { ... } }
 *   cancel &orders=X  -> [ { order: X, cancel: <refill id> } ]
 *   refill &order=X   -> { error: "The order is not completed" } unless completed
 *   refill_status     -> [ { refill: X, status: { ... } } ]
 *
 * It also reproduces the upstream bug where an unparseable `orders` value makes the
 * provider return its entire order history, so the leak-protection tests have
 * something to catch.
 */
const http = require('http');
const express = require('express');

function createMockProvider({ balance = 100, services } = {}) {
  const app = express();
  app.use(express.urlencoded({ extended: true }));
  app.use(express.json());

  const state = {
    balance,
    nextOrderId: 900000,
    nextRefillId: 5000,
    orders: new Map(),
    services: services || [
      { service: 1, name: 'Mock Followers', type: 'Default', rate: '0.10', min: 100, max: 1000000, refill: true, cancel: true, category: 'Mock' },
      { service: 2, name: 'Mock Views No Cancel', type: 'Default', rate: '0.01', min: 10, max: 100000, refill: false, cancel: false, category: 'Mock' },
    ],
  };

  app.post('/', (req, res) => {
    const { key, action } = req.body;
    if (!key) return res.json({ error: 'No API key supplied' });
    if (key !== 'mock-key') return res.json({ error: 'Invalid API key' });

    if (action === 'balance') {
      return res.json({ balance: state.balance.toFixed(7), currency: 'USD' });
    }

    if (action === 'services') {
      return res.json(state.services);
    }

    if (action === 'add') {
      const serviceId = Number(req.body.service);
      const service = state.services.find(s => Number(s.service) === serviceId);
      if (!service) return res.json({ error: 'Invalid service ID' });
      const quantity = Number(req.body.quantity);
      if (!Number.isFinite(quantity) || quantity <= 0) return res.json({ error: 'Invalid quantity' });

      const charge = (parseFloat(service.rate) / 1000) * quantity;
      if (charge > state.balance) return res.json({ error: 'Insufficient balance on the provider account' });

      state.balance -= charge;
      const orderId = String(state.nextOrderId++);
      state.orders.set(orderId, {
        charge: charge.toFixed(8),
        start_count: '',
        status: 'Pending',
        remains: String(quantity),
        currency: 'USD',
        quantity,
        service: serviceId,
        cancelable: service.cancel,
      });
      return res.json({ order: Number(orderId) });
    }

    if (action === 'status') {
      // Reproduce the upstream quirk: an unparseable id list returns the full history.
      const raw = req.body.orders;
      if (raw !== undefined && !/^\d+(,\d+)*$/.test(String(raw))) {
        const everything = {};
        for (const [id, value] of state.orders) everything[id] = value;
        if (Object.keys(everything).length === 0) return res.json({ error: 'Incorrect request' });
        return res.json(everything);
      }
      if (req.body.order !== undefined) {
        const order = state.orders.get(String(req.body.order));
        if (!order) return res.json({ error: 'Incorrect order ID' });
        return res.json(order);
      }
      const ids = String(raw || '').split(',').map(id => id.trim()).filter(Boolean);
      if (ids.length === 0) return res.json({ error: 'Incorrect request' });
      const output = {};
      for (const id of ids) {
        output[id] = state.orders.get(id) || { error: 'Incorrect order ID' };
      }
      return res.json(output);
    }

    if (action === 'cancel') {
      const ids = String(req.body.orders || req.body.order || '').split(',').map(id => id.trim()).filter(Boolean);
      if (ids.length === 0) return res.json({ error: 'Incorrect request' });
      const output = [];
      for (const id of ids) {
        const order = state.orders.get(id);
        if (!order) { output.push({ order: Number(id), cancel: { error: 'Incorrect order ID' } }); continue; }
        if (!order.cancelable) { output.push({ order: Number(id), cancel: { error: 'Cancel unavailable. Try again later.' } }); continue; }
        if (order.status !== 'Pending') { output.push({ order: Number(id), cancel: { error: 'Cancel unavailable. Try again later.' } }); continue; }
        order.status = 'Canceled';
        order.remains = '0';
        output.push({ order: Number(id), cancel: state.nextRefillId++ });
      }
      return res.json(output);
    }

    if (action === 'refill') {
      const id = String(req.body.order || '').trim();
      const order = state.orders.get(id);
      if (!order) return res.json({ error: 'Incorrect order ID' });
      if (order.status !== 'Completed') return res.json({ error: 'The order is not completed' });
      order.status = 'Processing';
      order.remains = order.quantity;
      return res.json({ order: Number(id), refill: state.nextRefillId++ });
    }

    if (action === 'refill_status') {
      const ids = String(req.body.refills || '').split(',').map(id => id.trim()).filter(Boolean);
      if (ids.length === 0) return res.json({ error: 'Incorrect request' });
      return res.json(ids.map(id => ({ refill: Number(id), status: { error: 'Refill not found' } })));
    }

    return res.json({ error: 'Invalid action' });
  });

  // Test helpers, not part of the provider contract.
  app.post('/__mock/complete/:id', (req, res) => {
    const order = state.orders.get(String(req.params.id));
    if (!order) return res.status(404).json({ error: 'no such order' });
    order.status = 'Completed';
    order.remains = '0';
    res.json({ ok: true });
  });
  app.post('/__mock/set-rate/:service', (req, res) => {
    const service = state.services.find(s => Number(s.service) === Number(req.params.service));
    if (!service) return res.status(404).json({ error: 'no such service' });
    service.rate = String(req.body.rate);
    res.json({ ok: true });
  });
  app.post('/__mock/remove/:service', (req, res) => {
    state.services = state.services.filter(s => Number(s.service) !== Number(req.params.service));
    res.json({ ok: true });
  });
  app.post('/__mock/add-service', (req, res) => {
    state.services.push(req.body);
    res.json({ ok: true });
  });
  app.get('/__mock/orders', (req, res) => res.json(Object.fromEntries(state.orders)));

  return { app, state };
}

function startMockProvider(port = 4321) {
  const { app, state } = createMockProvider();
  return new Promise((resolve) => {
    const server = app.listen(port, () => resolve({ server, state, url: `http://127.0.0.1:${port}` }));
  });
}

module.exports = { createMockProvider, startMockProvider };

if (require.main === module) {
  const port = Number(process.argv[2]) || 4321;
  startMockProvider(port).then(({ url }) => console.log(`Mock provider listening on ${url}`));
}
