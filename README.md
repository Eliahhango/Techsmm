# TechSMM

React SPA mirror of the TechSMM panel, backed by a self-contained Express + SQLite API
that proxies the upstream provider at `my.techsmm.com/api/v2`.

## Run

```bash
npm install
npm run dev          # Vite on :5173, API on :4000
```

`npm run dev` starts both halves. The Vite dev server proxies `/api` to the backend.

### Single-host deployment

The backend can serve the built SPA itself:

```bash
npm run build
STATIC_DIR=dist npm --prefix backend/backend start   # or: npm run serve
```

`STATIC_DIR` defaults to a `dist/` directory beside the backend (`backend/dist`).
When the SPA is deployed separately (Vercel), set `CORS_ORIGINS` on the API to the
frontend origin; same-origin requests are always accepted.

## Test

```bash
npm test             # API suite + headless-browser end-to-end suite
npm run test:api     # 39 API tests against a mock provider
npm run test:browser # 9 UI tests in headless Chromium (needs chromium installed)
```

Both suites talk to `backend/backend/test/mock-provider.js`, so no provider credits
are consumed and no live orders are created.

## Configuration

Backend environment (`backend/backend/.env`):

| Variable | Default | Purpose |
| --- | --- | --- |
| `PORT` | `4000` | Listen port |
| `DB_PATH` | `backend/backend/panel.db` | SQLite file |
| `JWT_SECRET` | dev fallback | Token signing key — required in production (the server refuses to start without it) |
| `ALLOW_REGISTRATION` | `true` | Set `false` for invite-only signup |
| `BRAND_NAME` | `TechSMM` | Brand shown in titles and the public config |
| `SUPPORT_EMAIL` | — | Support address written into the mirrored pages |
| `SUPPORT_PHONE` | — | Support phone (E.164); scraped numbers are stripped when empty |
| `TRUST_PROXY` | — | Set when behind a reverse proxy; otherwise rate limits key on the socket IP |
| `RESET_DELIVERY_URL` | — | Webhook that receives `{ email, token, expires_at }` for password resets |
| `FX_AUTO_REFRESH` | `true` | `false` pins the stored exchange rate (pair with the admin setting) |
| `TECHSMM_API_URL` | `https://my.techsmm.com/api/v2` | Provider endpoint |
| `TECHSMM_API_KEY` | — | Provider key |
| `MARKUP_MULTIPLIER` | `3` | Price multiplier over provider USD |
| `CORS_ORIGINS` | `http://localhost:5173` | Comma-separated allowed origins |
| `ADMIN_EMAIL` | — | Account promoted to admin at boot |
| `STATIC_DIR` | `backend/dist` | Directory served as the SPA build |
| `FALLBACK_EXCHANGE_RATE` | `2500` | USD→TZS rate when the live rate cannot be fetched |
| `RL_LOGIN_MAX` | `10` | Login attempts per IP per 15 minutes |
| `RL_REGISTER_MAX` | `5` | Registrations per IP per hour |
| `RL_ORDER_MAX` | `60` | Order requests per IP per hour |
| `RL_MASS_ORDER_MAX` | `10` | Mass-order requests per IP per hour |
| `RL_DEPOSIT_MAX` | `10` | Deposit attempts per IP per hour |
| `RL_TICKET_MAX` | `20` | Ticket actions per IP per hour |
| `RL_API_MAX` | `120` | Reseller API calls per IP per minute |
| `RL_REFRESH_MAX` | `12` | Manual order-status refreshes per IP per minute |
| `SNIPPE_API_KEY` | — | Snippe API key; deposits stay disabled until set |
| `SNIPPE_API_BASE_URL` | `https://api.snippe.sh` | Snippe endpoint (override for a sandbox) |
| `SNIPPE_WEBHOOK_SECRET` | — | Signing secret for `POST /api/webhooks/snippe` |
| `SNIPPE_WEBHOOK_URL` | — | Public HTTPS URL Snippe calls (e.g. `https://panel.example/api/webhooks/snippe`) |

## Operating as a service

- `GET /api/health` reports database liveness, provider/payment configuration and
  the cached catalogue size for load balancers and uptime checks.
- The catalogue (`/services`) and the provider update feed (`/updates`) are public;
  every wallet, order and admin surface requires a session.
- Registrations can be closed with `ALLOW_REGISTRATION=false`; the first account
  named by `ADMIN_EMAIL` is promoted to admin.
- Password changes and resets bump a per-user `token_version`, so every older JWT
  stops working immediately. Reset tokens are delivered out-of-band and are never
  returned by the API.
- `GET /api/config` exposes only branding, support contacts and whether signup and
  payments are open. Wholesale USD rates and the markup are never sent to clients.
- Child panels created by a reseller carry a `price_multiplier`; the reseller's
  catalogue and the orders they place use it, so resale pricing is enforced by the
  same code path as the order itself.

## Payments

Deposits go through [Snippe](https://docs.snippe.sh) mobile money (M-Pesa, Airtel,
Mixx by Yas, Halotel) in TZS. The customer enters an amount and the paying phone
number; the panel creates a `POST /v1/payments` request and shows the pending
deposit. The wallet is credited by the signed webhook, or by the status poll when
a webhook is late — both share one idempotent settle path, so a retry can never
credit twice. Webhooks are verified as HMAC-SHA256 over
`{X-Webhook-Timestamp}.{rawBody}` (the bare-body variant used by older payloads is
also accepted), with a 5-minute timestamp window. Underpaid events move the
deposit to `Underpaid` instead of crediting it.

Without `SNIPPE_API_KEY` the deposit endpoint returns `503` and the add-funds page
says so; there is no silent fallback to a fake payment.

## Layout

- `src/main.jsx` — SPA shell, routing, form interception, page hydration.
- `public/site/techsmm.com/` — mirrored HTML pages and assets.
- `backend/backend/server.js` — API, provider proxy, background jobs.
- `backend/backend/test/` — mock provider and API test suite.
- `test/browser.test.cjs` — headless-Chromium end-to-end suite.
