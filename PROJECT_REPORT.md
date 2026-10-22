# Project Status Report — August 16, 2026

## 1. TechSMM.com

### Status: DEPLOYED ✅ (backend complete)

- **GitHub:** https://github.com/Eliahhango/Techsmm
- **Vercel:** https://techsmm.vercel.app
- **Repo:** `/home/eliah/Desktop/Techsmm`

### What's Done
- Downloaded 115 HTML pages + 104 CDN assets from techsmm.com
- Localized all asset paths to `public/site/techsmm.com/`
- React SPA shell (Vite + React) with client-side routing and page hydration
- Express + SQLite backend (`backend/backend/server.js`) proxying the provider API
- Register/login/logout, JWT auth, TOTP 2FA, password reset by email token
- Orders: place, list with pagination and status filters, cancel, refill, live status
  polling, automatic refund on provider cancellation
- Deposits: four payment methods, method labels, admin approve/reject
- Reseller API v2 (`POST /api/v2`) with per-user API keys
- Admin console: users (role/status/balance), orders, deposits, tickets, settings
- Mass order, child panels, service updates feed, background sync jobs
- Test suites: 39 API tests + 9 headless-browser end-to-end tests (`npm test`)

### Known Limits
- Upstream provider balance is exhausted, so live order tests use a mock provider
- Provider requires a human to confirm cancellation of started orders
- Email delivery for password reset is not wired to an SMTP provider yet

---

## 2. Scouting.org (Scouting America)

### Status: BROKEN / INCOMPLETE ⚠️
- **GitHub:** https://github.com/Eliahhango/ScoutingAmerica
- **Vercel:** https://scouting-react.vercel.app (auto-deploy configured)
- **Local React App:** `/home/eliah/scouting-react`
- **Local Mirror:** `/home/eliah/scouting-local/www.scouting.org`

### What's Done
- Downloaded 44 HTML pages via Wayback Machine (Cloudflare blocked direct access)
- Downloaded 38 JS, 18 CSS, 30 images from Wayback Machine
- All asset references rewritten to local relative paths
- React SPA shell built (same pattern as TechSMM)

### What's NOT Working
- **Images missing** — most images failed to download from Wayback Machine (rate limiting + Cloudflare)
- **CSS broken** — many CSS files failed to download, page renders unstyled
- **Cloudflare protection** — could not bypass to download directly from scouting.org
- **Missing pages** — about/faq, international, programs/, training/, resources/ returned 403 from Wayback

### Why It's Broken
1. Site is behind Cloudflare Turnstile challenge — headless browsers can't solve it
2. Wayback Machine rate-limited parallel downloads — many CSS/JS/images failed
3. External CDN fonts (Typekit) and services (Google reCAPTCHA, analytics) won't load

### Potential Fix
- Retry asset downloads with sequential requests + delays
- Or wait for Cloudflare challenge to be solvable (requires real browser session)

---

## 3. Local Servers

| Site | Port | Status |
|------|------|--------|
| TechSMM React (preview) | 4173 | Ready |
| TechSMM API | 4000 | Ready |
| Scouting React | 4174 | Ready |
| TechSMM Local Mirror | 8000 | Ready |
| Scouting Local Mirror | 8765 | Ready |

---

## Files & Locations

```
/home/eliah/
├── techsmm-react/          # TechSMM React app (deployed)
├── techsmm-local/          # TechSMM raw mirror
├── scouting-react/         # Scouting React app (broken)
├── scouting-local/         # Scouting raw mirror
└── PROJECT_REPORT.md       # This file
```

---

## Next Actions
1. **TechSMM** — Wire transactional email (SMTP) for password reset and deposit notices
2. **TechSMM** — Top up the provider balance to exercise live order/cancel paths
3. **Scouting.org** — Retry failed asset downloads or skip for now
