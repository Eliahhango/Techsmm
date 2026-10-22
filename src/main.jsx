import React, { useEffect, useMemo, useRef, useState } from 'react'
import { createRoot } from 'react-dom/client'
import './styles.css'

const SITE_ROOT = new URL('site/techsmm.com/', window.location.href).pathname

// The catalogue and the provider update feed are public: they are the shop
// window. Anything that touches a wallet or an order requires a session.
const PROTECTED_PATHS = [
  '/dashboard',
  '/account',
  '/addfunds',
  '/child-panel',
  '/massorder',
  '/orders',
  '/tickets',
  '/api-dashboard',
  '/admin',
]

function requiresAuthentication(pathname) {
  const path = (pathname.replace(/\/+$/, '') || '/').replace(/\.html$/i, '')
  if (path === '/index') return true
  return PROTECTED_PATHS.some((protectedPath) => path === protectedPath || path.startsWith(`${protectedPath}/`))
}

function isAdminPath(pathname) {
  const path = (pathname.replace(/\/+$/, '') || '/').replace(/\.html$/i, '')
  return path === '/admin' || path.startsWith('/admin/')
}

async function apiFetch(input, options = {}) {
  const response = await fetch(input, options)
  if (response.status === 401) {
    localStorage.removeItem('token')
    if (window.location.pathname !== '/') {
      window.history.replaceState({}, '', '/')
      window.dispatchEvent(new PopStateEvent('popstate'))
    }
  }
  return response
}

// Small JSON helper: returns { ok, status, data } and never throws on a non-2xx.
async function apiJson(path, { method = 'GET', body, token } = {}) {
  const authToken = token ?? localStorage.getItem('token')
  const headers = { 'Content-Type': 'application/json' }
  if (authToken) headers.Authorization = `Bearer ${authToken}`
  try {
    const response = await apiFetch(path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) })
    let data = null
    try { data = await response.json() } catch { data = null }
    return { ok: response.ok, status: response.status, data }
  } catch (error) {
    return { ok: false, status: 0, data: { error: error.message } }
  }
}

function authHeaders(extra = {}) {
  return { 'Content-Type': 'application/json', Authorization: `Bearer ${localStorage.getItem('token')}`, ...extra }
}

function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>'"]/g, (character) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', "'": '&#39;', '"': '&quot;',
  }[character]))
}

function safeExternalUrl(value) {
  try {
    const url = new URL(String(value || ''))
    return ['http:', 'https:'].includes(url.protocol) ? url.href : '#'
  } catch {
    return '#'
  }
}

function sourceForPath(pathname, search = '') {
  const isLoggedIn = !!localStorage.getItem('token')
  if (pathname === '/' || pathname === '') return isLoggedIn ? 'index.html' : 'landing.html'
  let clean = pathname.replace(/^\/+/, '').replace(/^(?:Techsmm|techsmm\.com)\//i, '')
  clean = clean.replace(/^services\.html\//i, '')
  clean = clean.replace(/\.html\.html$/i, '.html')
  if (clean.toLowerCase() === 'blog/index.html') clean = 'blog.html'
  if (clean === 'api' && isLoggedIn) return 'api-dashboard.html'
  if (clean === 'blog') {
    const page = new URLSearchParams(search).get('page')
    if (page && /^\d+(?:\.html)?$/.test(page)) return `blog-page-${page.replace(/\.html$/, '')}.html`
  }
  if (clean.endsWith('.html')) return clean
  return `${clean}.html`
}

function localAsset(url) {
  if (!url) return url
  if (url.startsWith('/site/')) return url
  url = url.replace(/^\/techsmm\.com\/services\.html\//, '/')
  const value = url.replace(/^https?:\/\/[^/]+\//, '').replace(/^\/+/, '').replace(/^\.\//, '').replace(/^(\.\.\/)+/, '')
  if (value.startsWith('storage.') || value.startsWith('cdn.') || value.startsWith('cdnjs.') || value.startsWith('code.') || value.startsWith('unpkg.') || value.startsWith('oss.maxcdn.')) {
    return `/site/${value}`
  }
  return url
}

function normalizeRoute(value) {
  if (!value || value.startsWith('#') || value.startsWith('mailto:') || value.startsWith('tel:') || value.startsWith('javascript:')) return value
  let target
  try { target = new URL(value, window.location.href) } catch { return value }
  if (target.hostname !== window.location.hostname && !/^(www\.)?techsmm\.com$/i.test(target.hostname)) return value
  let path = target.pathname.replace(/^\/+(?:techsmm\.com\/)?/i, '/')
  path = path.replace(/^\/services\.html\//i, '/')
  path = path.replace(/\.html\.html$/i, '.html')
  if (path === '/index.html' || path === '/') return '/'
  if (path === '/blog/index.html' || path === '/blog.html') return '/blog'
  const blogPage = path.match(/^\/blog-page-(\d+)\.html$/i)
  if (blogPage) return `/blog?page=${blogPage[1]}`
  return path.replace(/\.html$/i, '') + target.search
}

// ─── Fetch current user from backend ───────────────────────
async function fetchCurrentUser() {
  const token = localStorage.getItem('token')
  if (!token) return null
  try {
    const resp = await apiFetch('/api/me', { headers: { Authorization: `Bearer ${token}` } })
    if (!resp.ok) return null
    const data = await resp.json()
    return data.user || null
  } catch { return null }
}

// ─── Public deployment config (branding, contacts, signup) ─
let PUBLIC_CONFIG = null
async function loadPublicConfig() {
  if (PUBLIC_CONFIG) return PUBLIC_CONFIG
  try {
    const resp = await fetch('/api/config')
    if (resp.ok) PUBLIC_CONFIG = await resp.json()
  } catch { }
  return PUBLIC_CONFIG || { brand: 'TechSMM', support_email: '', support_phone: '', registration_open: true, currency: 'TZS' }
}

function brandName(config) {
  return (config && config.brand) || 'TechSMM'
}

function titleForPath(pathname, brand) {
  const section = pathname.replace(/\/+$/, '')
  if (!section || section === '') return `${brand} — Social Media Marketing Panel`
  if (section.startsWith('/services')) return `Services · ${brand}`
  if (section.startsWith('/orders')) return `Orders · ${brand}`
  if (section.startsWith('/addfunds')) return `Add funds · ${brand}`
  if (section.startsWith('/dashboard')) return `Dashboard · ${brand}`
  if (section.startsWith('/account')) return `Account · ${brand}`
  if (section.startsWith('/api')) return `API · ${brand}`
  if (section.startsWith('/tickets')) return `Support · ${brand}`
  if (section.startsWith('/updates')) return `Updates · ${brand}`
  if (section.startsWith('/child-panel')) return `Child panels · ${brand}`
  return `${brand}`
}

// ─── Replace hardcoded user data in HTML ───────────────────
function replaceHardcodedData(doc, user) {
  if (!user) return

  // The mirrored pages ship neutral placeholders; every account value comes from
  // /api/me. data-hydrate is the explicit contract, the class selectors catch the
  // older markup that predates it.
  const setText = (selector, value) => doc.querySelectorAll(selector).forEach((el) => { el.textContent = value })
  setText('[data-hydrate="username"], .v2_user_info h5', user.username || 'Account')
  setText('[data-hydrate="balance"], .balance', `TSH ${Number(user.balance_tzs || 0).toLocaleString()}`)
  setText('[data-hydrate="user-id"]', String(user.id || ''))
  setText('[data-hydrate="email"]', user.email || '')

  const accountFields = doc.querySelectorAll('#accountpage input[readonly]')
  if (accountFields[0]) accountFields[0].value = user.username
  if (accountFields[1]) accountFields[1].value = user.email || ''
  const currentEmail = doc.querySelector('#current-email')
  if (currentEmail) currentEmail.textContent = user.email || ''
  const language = doc.querySelector('#language')
  if (language && user.language) language.value = user.language
  const timezone = doc.querySelector('#timezone')
  if (timezone && user.timezone !== undefined) timezone.value = String(user.timezone)

  // 5. Replace fav_user_name in any remaining inline scripts
  doc.querySelectorAll('script').forEach((el) => {
    el.textContent = el.textContent.replace(/fav_user_name\s*=\s*"[^"]*"/, `fav_user_name = "${user.username}"`)
  })

  // Inline scripts set fav_user_name from the scrape; keep it in sync.
  doc.querySelectorAll('script').forEach((el) => {
    if (el.textContent.includes('fav_user_name')) {
      el.textContent = el.textContent.replace(/fav_user_name\s*=\s*"[^"]*"/, `fav_user_name = "${user.username}"`)
    }
  })
}

function replaceContactPhone(doc, config) {
  if (!doc.body) return
  const supportPhone = String((config && config.support_phone) || '').replace(/[^\d+]/g, '')
  const supportEmail = (config && config.support_email) || ''
  // The scrape carries the previous operator's Bangladesh numbers. Replace them
  // with this deployment's contact details, or strip the link entirely.
  doc.querySelectorAll('a[href^="tel:"]').forEach((link) => {
    if (supportPhone) {
      link.setAttribute('href', `tel:${supportPhone}`)
      link.textContent = supportPhone.startsWith('+') ? supportPhone : `+${supportPhone}`
    } else {
      link.removeAttribute('href')
    }
  })
  if (supportEmail) {
    doc.querySelectorAll('a[href^="mailto:"]').forEach((link) => {
      link.setAttribute('href', `mailto:${supportEmail}`)
      link.textContent = supportEmail
    })
  }
  doc.body.innerHTML = doc.body.innerHTML
    .replaceAll('8801728744283', supportPhone)
    .replaceAll('8801708924551', supportPhone)
    .replaceAll('copyright 2023', `copyright ${new Date().getFullYear()}`)
}

// ─── Replace USD prices with TZS in services table ────────
async function replacePricesWithTZS(doc) {
  try {
    const token = localStorage.getItem('token')
    const resp = await apiFetch('/api/services', token ? { headers: { Authorization: `Bearer ${token}` } } : undefined)
    if (!resp.ok) return
    const data = await resp.json()
    if (!data.services) return

    // Build map: service_id → rate_tzs
    const priceMap = {}
    for (const s of data.services) {
      priceMap[s.service] = s.rate_tzs
    }

    // Replace $X.XX prices in table cells with TSH amounts
    doc.querySelectorAll('table tr').forEach((row) => {
      const idEl = row.querySelector('[data-filter-table-service-id], .order_id')
      if (!idEl) return
      const serviceId = idEl.textContent.trim() || idEl.getAttribute('data-filter-table-service-id')
      const tzsRate = priceMap[serviceId]
      if (!tzsRate) return

      // Find the <td> with dollar amount (rate per 1000)
      row.querySelectorAll('td').forEach((td) => {
        const text = td.textContent.trim()
        if (/^\$[\d.]+$/.test(text)) {
          td.textContent = `TSH ${tzsRate.toLocaleString()}`
        }
      })

      // Fix onclick handlers like showDetails(id,min,max,'$0.14')
      row.querySelectorAll('[onclick]').forEach((el) => {
        const onclick = el.getAttribute('onclick')
        if (onclick && onclick.includes('$')) {
          el.setAttribute('onclick', onclick.replace(/\$[\d.]+/g, `TSH ${tzsRate.toLocaleString()}`))
        }
      })
    })
  } catch { }
}

// ─── Services page: render the live provider catalogue ────
// The mirrored services.html is a scrape taken when the site was downloaded: its
// ids drift from the provider (services disappear, new ones never appear), so the
// table is rebuilt from /api/services on every visit.
async function populateServicesPage(doc) {
  try {
    const token = localStorage.getItem('token')
    const resp = await apiFetch('/api/services', token ? { headers: { Authorization: `Bearer ${token}` } } : undefined)
    if (!resp.ok) return
    const data = await resp.json()
    if (!data.categories) return

    const table = doc.querySelector('#service-table')
    if (!table) return

    const categories = data.categories
    const catNames = Object.keys(categories).sort((a, b) => a.localeCompare(b))
    const parts = []

    for (const cat of catNames) {
      const list = categories[cat]
      if (!list || !list.length) continue
      parts.push(
        `<thead class="category_filterable" data-cat="${escapeHtml(cat)}">` +
          `<tr class="catetitle"><td colspan="8">${getCategoryIcon(cat)} <strong>${escapeHtml(cat)}</strong></td></tr>` +
          '<tr><th>ID</th><th>Service</th><th>Rate per 1000</th><th>Min order</th><th>Max order</th>' +
          '<th class="nowrap">Average time</th><th>Description</th><th>Order</th></tr>' +
        '</thead>'
      )
      parts.push('<tbody>')
      for (const s of list) {
        const price = Number.isFinite(Number(s.rate_tzs))
          ? `TSH ${escapeHtml(formatTzs(s.rate_tzs))}`
          : 'Unavailable'
        const badges = (s.refill ? '<span class="badge bg-success">Refill</span> ' : '') +
          (s.cancel ? '<span class="badge bg-info text-dark">Cancel</span>' : '')
        parts.push(
          `<tr data-category="${escapeHtml(cat)}">` +
            `<td data-filter-table-service-id="${escapeHtml(s.service)}"><span class="order_id">${escapeHtml(s.service)}</span></td>` +
            `<td class="service-name" data-filter-table-service-name="true">${escapeHtml(s.name)}</td>` +
            `<td>${price}</td>` +
            `<td>${Number(s.min).toLocaleString()}</td>` +
            `<td>${Number(s.max).toLocaleString()}</td>` +
            `<td>${escapeHtml(s.avg_time || s.average_time || '-')}</td>` +
            `<td>${badges}</td>` +
            `<td><a class="btn btn-sm btn-primary" href="./?service=${encodeURIComponent(s.service)}">Order</a></td>` +
          '</tr>'
        )
      }
      parts.push('</tbody>')
    }

    table.innerHTML = parts.join('')

    // The mirrored page's own filter script is part of the scrape and never runs,
    // so wire the search box and category filter to the rebuilt rows.
    const search = doc.querySelector('#search')
    const catFilter = doc.querySelector('#cat_filter')

    function applyFilters() {
      const term = (search ? search.value : '').trim().toLowerCase()
      const wantedCat = catFilter ? catFilter.value : ''
      table.querySelectorAll('tbody tr').forEach((row) => {
        const matchesTerm = !term || row.textContent.toLowerCase().includes(term)
        const matchesCat = !wantedCat || row.dataset.category === wantedCat
        row.style.display = matchesTerm && matchesCat ? '' : 'none'
      })
      table.querySelectorAll('thead.category_filterable').forEach((head) => {
        const cat = head.dataset.cat
        const body = head.nextElementSibling
        const visible = body && Array.from(body.children).some((row) => row.style.display !== 'none')
        head.style.display = visible && (!wantedCat || cat === wantedCat) ? '' : 'none'
      })
    }

    if (search) search.addEventListener('input', applyFilters)
    if (catFilter) catFilter.addEventListener('change', applyFilters)
  } catch (error) {
    console.warn('Services page render failed:', error.message)
  }
}

function formatTzs(value) {
  const amount = Number(value)
  if (!Number.isFinite(amount)) return '-'
  return amount.toLocaleString(undefined, { minimumFractionDigits: 0, maximumFractionDigits: 2 })
}

function servicePriceLabel(s) {
  return Number.isFinite(Number(s.rate_tzs))
    ? `TSH ${formatTzs(s.rate_tzs)} per 1000`
    : 'Price unavailable'
}

// ─── Dynamic Order Form: fetch services from API ──────────
function getCategoryIcon(cat) {
  const c = cat.toLowerCase()
  if (c.includes('tiktok')) return '<i class="fab fa-tiktok"></i>'
  if (c.includes('facebook')) return '<i class="fab fa-facebook"></i>'
  if (c.includes('instagram')) return '<i class="fab fa-instagram"></i>'
  if (c.includes('youtube')) return '<i class="fab fa-youtube"></i>'
  if (c.includes('whatsapp')) return '<i class="fab fa-whatsapp"></i>'
  if (c.includes('twitter') || c.includes('x ')) return '<i class="fab fa-twitter"></i>'
  if (c.includes('telegram')) return '<i class="fab fa-telegram"></i>'
  if (c.includes('linkedin')) return '<i class="fab fa-linkedin"></i>'
  if (c.includes('spotify')) return '<i class="fab fa-spotify"></i>'
  if (c.includes('snapchat')) return '<i class="fab fa-snapchat"></i>'
  if (c.includes('discord')) return '<i class="fab fa-discord"></i>'
  if (c.includes('reddit')) return '<i class="fab fa-reddit"></i>'
  if (c.includes('pinterest')) return '<i class="fab fa-pinterest"></i>'
  return '<i class="fas fa-globe"></i>'
}

function createCustomSelect(selectEl, items, onChange, renderItem) {
  const wrapper = selectEl.ownerDocument.createElement('div')
  wrapper.className = 'custom-select-wrapper'
  wrapper.style.cssText = 'position:relative;width:100%;'

  const trigger = selectEl.ownerDocument.createElement('div')
  trigger.className = 'custom-select-trigger'
  trigger.style.cssText = 'background:#f1f2f6;border:0;border-radius:14px;min-height:46px;padding:10px 16px;color:#0c0d0e;cursor:pointer;display:flex;align-items:center;justify-content:space-between;font-size:17px;line-height:1.35;'

  const arrow = selectEl.ownerDocument.createElement('span')
  arrow.innerHTML = '<i class="fas fa-chevron-down"></i>'
  arrow.style.cssText = 'color:#85898e;font-size:12px;transition:transform 0.2s;'

  const panel = selectEl.ownerDocument.createElement('div')
  panel.className = 'custom-select-panel'
  panel.style.cssText = 'display:none;position:absolute;top:calc(100% + 4px);left:0;right:0;background:#fff;border:1px solid #e1e4e8;border-radius:14px;max-height:400px;overflow-y:auto;z-index:10000;box-shadow:0 12px 28px rgba(12,13,14,0.16);'

  const searchInput = selectEl.ownerDocument.createElement('input')
  searchInput.type = 'text'
  searchInput.placeholder = 'Search...'
  searchInput.style.cssText = 'width:100%;box-sizing:border-box;padding:12px 14px;background:#fff;border:0;border-bottom:1px solid #e1e4e8;color:#0c0d0e;font-size:14px;outline:none;position:sticky;top:0;z-index:1;'

  panel.appendChild(searchInput)

  // Mirror the choices into the native <select> as real <option>s. The scraped
  // markup ships an empty select, so assigning selectEl.value would silently stay
  // "" and the form would submit no service at all.
  const previousValue = selectEl.value
  selectEl.innerHTML = ''
  for (const item of items) {
    const option = selectEl.ownerDocument.createElement('option')
    option.value = item.value
    option.textContent = item.label
    selectEl.appendChild(option)
  }
  const initialItem = items.find((item) => item.value === previousValue) || items[0]
  if (initialItem) selectEl.value = initialItem.value

  let selectedValue = initialItem ? initialItem.value : ''
  let selectedLabel = initialItem ? initialItem.label : 'Select...'

  function renderItems(filter = '') {
    const existingItems = panel.querySelectorAll('.custom-select-option')
    existingItems.forEach(el => el.remove())
    const lf = filter.toLowerCase()
    items.filter(item => !lf || item.label.toLowerCase().includes(lf)).forEach(item => {
      const opt = selectEl.ownerDocument.createElement('div')
      opt.className = 'custom-select-option'
      opt.style.cssText = 'padding:12px 14px;cursor:pointer;color:#0c0d0e;font-size:15px;display:flex;align-items:center;gap:10px;border-bottom:1px solid #edf0f2;transition:background 0.15s;'
      opt.innerHTML = renderItem ? renderItem(item) : `<span>${item.label}</span>`
      opt.dataset.value = item.value
      if (item.value === selectedValue) { opt.style.background = '#f1f2f6'; opt.style.color = '#0c0d0e' }
      opt.addEventListener('mouseenter', () => { opt.style.background = '#f1f2f6'; opt.style.color = '#0c0d0e' })
      opt.addEventListener('mouseleave', () => { if (item.value !== selectedValue) { opt.style.background = 'transparent'; opt.style.color = '#0c0d0e' } })
      opt.addEventListener('click', () => {
        selectedValue = item.value
        selectedLabel = item.label
        selectEl.value = selectedValue
        trigger.querySelector('.trigger-label').innerHTML = renderItem ? renderItem(item) : `<span>${item.label}</span>`
        panel.style.display = 'none'
        arrow.querySelector('i').style.transform = 'rotate(0deg)'
        searchInput.value = ''
        if (onChange) onChange(item.value)
      })
      panel.appendChild(opt)
    })
  }

  trigger.addEventListener('click', (e) => {
    e.stopPropagation()
    const wasOpen = panel.style.display === 'block'
    // Close all other custom selects
    selectEl.ownerDocument.querySelectorAll('.custom-select-panel').forEach(p => p.style.display = 'none')
    selectEl.ownerDocument.querySelectorAll('.custom-select-trigger .fa-chevron-down').forEach(a => a.style.transform = 'rotate(0deg)')
    if (!wasOpen) {
      panel.style.display = 'block'
      arrow.querySelector('i').style.transform = 'rotate(180deg)'
      searchInput.focus()
      renderItems()
    }
  })

  searchInput.addEventListener('input', () => renderItems(searchInput.value))
  searchInput.addEventListener('click', (e) => e.stopPropagation())

  selectEl.ownerDocument.addEventListener('click', () => {
    panel.style.display = 'none'
    arrow.querySelector('i').style.transform = 'rotate(0deg)'
  })

  trigger.appendChild(selectEl.ownerDocument.createElement('span'))
  trigger.querySelector('span:last-child').className = 'trigger-label'
  trigger.querySelector('span:last-child').style.cssText = 'flex:1;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;'
  trigger.querySelector('span:last-child').innerHTML = initialItem ? (renderItem ? renderItem(initialItem) : `<span>${initialItem.label}</span>`) : '<span>Select...</span>'
  trigger.appendChild(arrow)

  wrapper.appendChild(trigger)
  wrapper.appendChild(panel)
  selectEl.style.display = 'none'
  selectEl.parentNode.insertBefore(wrapper, selectEl.nextSibling)

  renderItems()
  return { setSelected: (val) => { selectedValue = val; selectEl.value = val; const item = items.find(i => i.value === val); if (item) { selectedLabel = item.label; trigger.querySelector('.trigger-label').innerHTML = renderItem ? renderItem(item) : `<span>${item.label}</span>`; if (onChange) onChange(val) } }, getValue: () => selectedValue }
}

async function setupDynamicOrderForm(doc) {
  try {
    const token = localStorage.getItem('token')
    if (!token) return
    const resp = await apiFetch('/api/services', { headers: { Authorization: `Bearer ${token}` } })
    if (!resp.ok) return
    const data = await resp.json()
    if (!data.categories) return

    const categories = data.categories
    const catNames = Object.keys(categories)

    // Category items for custom dropdown
    const catItems = catNames.map(cat => ({ value: cat, label: cat, icon: getCategoryIcon(cat) }))

    const catSelect = doc.querySelector('#orderform-category')
    const serviceSelect = doc.querySelector('#orderform-service')

    function populateServices(category) {
      if (!serviceSelect) return
      const services = categories[category] || []
      const svcItems = services.map(s => ({
        value: String(s.service),
        label: `[${s.service}] ${s.name} - ${servicePriceLabel(s)}`,
        service: s
      }))

      if (window._svcSelectCtrl) {
        // Remove old custom dropdown
        const oldWrapper = serviceSelect.parentNode.querySelector('.custom-select-wrapper')
        if (oldWrapper) oldWrapper.remove()
        window._svcSelectCtrl = null
      }

      window._svcSelectCtrl = createCustomSelect(serviceSelect, svcItems, (val) => {
        const svc = services.find(s => String(s.service) === val)
        if (svc) updateServiceDetails(svc, doc)
      }, (item) => {
        const s = item.service
        const refill = s.refill ? ' <span style="color:#4ade80;font-weight:600;">REFILL</span>' : ' <span style="color:#f87171;">NO REFILL</span>'
        return `<span style="background:#0c0d0e;color:#fff;padding:3px 8px;border-radius:999px;font-size:12px;font-weight:700;">${escapeHtml(s.service)}</span> <span style="flex:1;min-width:0;white-space:normal;">${escapeHtml(s.name)}${refill} - ${escapeHtml(servicePriceLabel(s))}</span>`
      })

      // The custom dropdown paints a label but does not touch the native select,
      // so without this the form would submit an empty service. setSelected sets
      // the value, the label and runs updateServiceDetails through onChange.
      if (services.length > 0 && window._svcSelectCtrl) {
        window._svcSelectCtrl.setSelected(String(services[0].service))
      }
    }

    let currentService = null

    // The charge the backend will debit: ceil(rate_tzs * quantity / 1000), floor 1 TZS.
    // Same formula as priceOrder on the server, so the quoted total is the invoice.
    function updateCharge(d) {
      const qtyInput = d.querySelector('#orderform-quantity')
      const chargeInput = d.querySelector('#charge')
      if (!qtyInput || !chargeInput) return
      const quantity = Number(qtyInput.value)
      if (!currentService || !Number.isFinite(quantity) || quantity <= 0) {
        chargeInput.value = ''
        return
      }
      const total = Math.max(1, Math.ceil((Number(currentService.rate_tzs) * quantity) / 1000))
      chargeInput.value = `TSH ${total.toLocaleString()}`
    }

    function updateServiceDetails(svc, d) {
      currentService = svc
      const minMaxEl = d.querySelector('[data-id="serviceMinMax"]') || d.querySelector('.min_max')
      if (minMaxEl) minMaxEl.textContent = `Min: ${svc.min} - Max: ${svc.max.toLocaleString()}`
      const minMaxDisplay = d.querySelector('#min-max-display')
      if (minMaxDisplay) minMaxDisplay.textContent = `Min: ${svc.min} - Max: ${svc.max.toLocaleString()}`
      const priceEl = d.querySelector('[data-id="servicePrice"]') || d.querySelector('.service_price')
      if (priceEl) priceEl.textContent = servicePriceLabel(svc)
      const qtyInput = d.querySelector('#orderform-quantity')
      if (qtyInput) { qtyInput.min = svc.min; qtyInput.max = svc.max }
      updateCharge(d)
    }

    // Create custom category dropdown
    if (catSelect && catItems.length > 0) {
      window._catSelectCtrl = createCustomSelect(catSelect, catItems, (val) => {
        populateServices(val)
      }, (item) => {
        return `<span style="width:22px;text-align:center;">${item.icon}</span> <span style="flex:1;min-width:0;white-space:normal;">${escapeHtml(item.label)} <sup style="color:#7da51b;font-size:10px;">NEW</sup></span>`
      })
    }

    // Recalculate the charge as the customer edits the quantity.
    const quantityField = doc.querySelector('#orderform-quantity')
    if (quantityField && quantityField.dataset.chargeBound !== '1') {
      quantityField.dataset.chargeBound = '1'
      const recalc = () => updateCharge(doc)
      quantityField.addEventListener('input', recalc)
      quantityField.addEventListener('change', recalc)
    }

    if (catNames.length > 0) {
      // /services links each row to /?service=<id>; land on that service.
      const requested = new URLSearchParams(window.location.search).get('service')
      const wanted = requested
        ? data.services.find((s) => String(s.service) === String(requested))
        : null
      const initialCategory = wanted && wanted.category ? wanted.category : catNames[0]
      // Keep the native category select in step with the label the customer sees.
      if (catNames.includes(initialCategory) && window._catSelectCtrl) {
        window._catSelectCtrl.setSelected(initialCategory)
      } else {
        populateServices(initialCategory)
      }
      if (wanted && window._svcSelectCtrl) window._svcSelectCtrl.setSelected(String(wanted.service))
    }

    // Setup search box
    const searchInput = doc.querySelector('#template-input') || doc.querySelector('#new-order-search input')
    const searchDropdown = doc.querySelector('#new-order-search')
    if (searchInput && searchDropdown) {
      // Create results container
      let resultsDiv = searchDropdown.querySelector('.search-results')
      if (!resultsDiv) {
        resultsDiv = doc.createElement('div')
        resultsDiv.className = 'search-results'
        resultsDiv.style.cssText = 'position:absolute;top:100%;left:0;right:0;background:#1a1a2e;border:1px solid #333;border-radius:8px;max-height:400px;overflow-y:auto;z-index:9999;display:none;'
        searchDropdown.appendChild(resultsDiv)
      }

      let debounceTimer
      searchInput.addEventListener('input', (e) => {
        clearTimeout(debounceTimer)
        const q = e.target.value.trim()
        if (q.length < 2) { resultsDiv.style.display = 'none'; return }
        debounceTimer = setTimeout(async () => {
          try {
            const sr = await apiFetch(`/api/services/search?q=${encodeURIComponent(q)}`, { headers: { Authorization: `Bearer ${token}` } })
            if (!sr.ok) return
            const sd = await sr.json()
            if (!sd.services || sd.services.length === 0) { resultsDiv.style.display = 'none'; return }
            resultsDiv.innerHTML = ''
            sd.services.forEach(s => {
              const item = doc.createElement('div')
              item.className = 'search-result-item'
              item.style.cssText = 'padding:10px 14px;cursor:pointer;border-bottom:1px solid #333;display:flex;align-items:center;gap:10px;color:#fff;font-size:13px;'
              item.innerHTML = `<span style="background:#f97316;color:#fff;padding:2px 8px;border-radius:4px;font-size:11px;font-weight:600;">${escapeHtml(s.service)}</span> <span>${escapeHtml(s.name)} - ${escapeHtml(servicePriceLabel(s))}</span>`
              item.addEventListener('mouseenter', () => item.style.background = '#2a2a3e')
              item.addEventListener('mouseleave', () => item.style.background = 'transparent')
              item.addEventListener('click', () => {
                // Set category using custom select controller
                if (window._catSelectCtrl) {
                  window._catSelectCtrl.setSelected(s.category)
                }
                // Set service using custom select controller (after category change populates services)
                setTimeout(() => {
                  if (window._svcSelectCtrl) {
                    window._svcSelectCtrl.setSelected(String(s.service))
                  }
                }, 100)
                searchInput.value = s.name
                resultsDiv.style.display = 'none'
              })
              resultsDiv.appendChild(item)
            })
            resultsDiv.style.display = 'block'
          } catch { }
        }, 300)
      })

      // Close dropdown on outside click
      doc.addEventListener('click', (e) => {
        if (!searchDropdown.contains(e.target)) resultsDiv.style.display = 'none'
      })
    }
  } catch { }
}

// ─── Account page: existing API key and 2FA state ──────────
async function populateAccountPage(doc) {
  const { ok, data } = await apiJson('/api/account/api-key')
  if (ok) {
    const keyField = doc.querySelector('#api_key')
    if (keyField) {
      keyField.value = data?.api_key || '********************************'
      keyField.title = data?.api_key ? 'Click to copy your API key' : 'No API key generated yet'
    }
  }

  const { ok: meOk, data: me } = await apiJson('/api/me')
  if (meOk && me?.user) {
    const statusBlock = doc.querySelector('#twofa-status')
    if (statusBlock) {
      statusBlock.textContent = me.user.twofa_enabled
        ? 'Two-factor authentication is enabled for this account.'
        : 'Two-factor authentication is not enabled.'
    }
  }
}

// ─── API dashboard: show the caller's reseller key ──────────
async function populateApiDashboard(doc) {
  const { ok, data } = await apiJson('/api/account/api-key')
  if (!ok) return
  const key = data?.api_key || null
  const banner = doc.querySelector('#api-key-banner') || (() => {
    const container = doc.createElement('div')
    container.id = 'api-key-banner'
    container.className = 'alert alert-info'
    container.style.margin = '16px 0'
    doc.querySelector('#main_container')?.prepend(container)
    return container
  })()

  banner.innerHTML = key
    ? `<strong>Your API key:</strong> <code style="word-break:break-all">${escapeHtml(key)}</code>
       <p style="margin:8px 0 0">Send it as <code>key</code> with <code>POST https://techsmm.com/api/v2</code>.
       Actions: <code>services</code>, <code>add</code>, <code>status</code>, <code>balance</code>,
       <code>cancel</code>, <code>refill</code>.</p>`
    : `<strong>No API key yet.</strong> Generate one on the <a href="/account">Account page</a> to use the reseller API.`

  const keyField = doc.querySelector('#api_key')
  if (keyField && key) keyField.value = key
}

// ─── Updates feed: provider price and availability changes ─
async function populateUpdates(doc, pathname) {
  const kind = pathname.includes('/updates/') ? pathname.split('/updates/')[1] : ''
  const query = kind && ['new', 'increased', 'decreased', 'enabled', 'disabled'].includes(kind) ? `?kind=${kind}` : ''
  const { ok, data } = await apiJson(`/api/updates${query}`)
  if (!ok || !data?.updates) return

  const tbody = doc.querySelector('#service-table tbody')
  if (!tbody) return
  tbody.innerHTML = ''

  if (data.updates.length === 0) {
    tbody.innerHTML = '<tr><td colspan="4" style="text-align:center">No updates yet</td></tr>'
    return
  }

  const badgeClass = {
    new: 'rate_increase',
    increased: 'rate_increase',
    decreased: 'rate_decreased',
    enabled: 'rate_increase',
    disabled: 'rate_decreased',
  }

  data.updates.forEach((update) => {
    const tr = doc.createElement('tr')
    tr.innerHTML = `
      <td><span class="order_id">${escapeHtml(update.service_id)}</span></td>
      <td>${escapeHtml(update.message)}</td>
      <td>${escapeHtml(String(update.created_at || '').slice(0, 10))}</td>
      <td>
        <div class="update_status">
          <span class="update_status_badger ${badgeClass[update.kind] || ''}">${escapeHtml(update.message)}</span>
        </div>
      </td>
    `
    tbody.appendChild(tr)
  })
}

// ─── Fetch deposits for logged-in user ─────────────────────
async function populateDeposits(doc) {
  try {
    const token = localStorage.getItem('token')
    if (!token) return
    const resp = await apiFetch('/api/deposits', { headers: { Authorization: `Bearer ${token}` } })
    if (!resp.ok) return
    const data = await resp.json()
    if (!data.deposits) return

    setupSnippeDepositForm(doc)

    const tbody = doc.querySelector('#addfundTable tbody')
    if (!tbody) return

    // Clear existing table body
    tbody.innerHTML = ''

    // Add actual deposits
    data.deposits.forEach((dep) => {
      const tr = doc.createElement('tr')
      const dateStr = new Date(dep.created_at).toLocaleString()
      const method = dep.method_label || dep.method
      tr.innerHTML = `
        <td><span class="tab_id">${escapeHtml(dep.id)}</span></td>
        <td><span class="tab_date">${escapeHtml(dateStr)}</span></td>
        <td><span class="tab_focus">${escapeHtml(method)} (${escapeHtml(dep.status)})</span></td>
        <td><div class="tab_amount">${escapeHtml(Number(dep.amount_tzs).toLocaleString())} TSH</div></td>
      `
      tbody.appendChild(tr)
    })
  } catch { }
}

// ─── Snippe deposit form ───────────────────────────────────
function depositStatusNode(doc) {
  let node = doc.querySelector('#deposit-status')
  if (!node) {
    node = doc.createElement('div')
    node.id = 'deposit-status'
    node.className = 'alert mt-3'
    node.style.display = 'none'
    const form = doc.querySelector('#method')?.closest('form')
    if (form) form.appendChild(node)
  }
  return node
}

function showDepositStatus(doc, message, kind) {
  const node = depositStatusNode(doc)
  if (!node) return
  node.className = `alert alert-${kind || 'info'} mt-3`
  node.textContent = message
  node.style.display = 'block'
}

async function pollDepositStatus(doc, depositId, token) {
  const deadline = Date.now() + 150000
  while (Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 4000))
    try {
      const resp = await apiFetch(`/api/deposits/${depositId}/status`, { headers: { Authorization: `Bearer ${token}` } })
      if (!resp.ok) continue
      const data = await resp.json()
      const status = data.deposit && data.deposit.status
      if (status === 'Approved') {
        showDepositStatus(doc, `Deposit #${depositId} confirmed. Your balance has been credited.`, 'success')
        setTimeout(() => window.location.reload(), 1500)
        return
      }
      if (status === 'Failed' || status === 'Underpaid') {
        showDepositStatus(doc, `Deposit #${depositId} is ${status.toLowerCase()}. No balance was credited.`, 'danger')
        return
      }
    } catch { /* keep polling */ }
  }
  showDepositStatus(doc, `Payment for deposit #${depositId} is still pending. It will be credited automatically once Snippe confirms it.`, 'warning')
}

async function setupSnippeDepositForm(doc) {
  const methodSelect = doc.querySelector('#method')
  if (!methodSelect || methodSelect.dataset.snippe === '1') return
  methodSelect.dataset.snippe = '1'
  let info = { enabled: true, methods: [], min_tzs: 500 }
  try {
    const resp = await apiFetch('/api/payment-methods')
    if (resp.ok) info = await resp.json()
  } catch { }

  const methods = Array.isArray(info.methods) && info.methods.length
    ? info.methods
    : [{ id: 'snippe', label: 'Mobile money — M-Pesa, Airtel, Mixx by Yas, Halotel' }]
  methodSelect.innerHTML = ''
  methods.forEach((m) => {
    const option = doc.createElement('option')
    option.value = m.id
    option.textContent = m.label
    methodSelect.appendChild(option)
  })

  if (!doc.querySelector('#deposit-phone')) {
    const group = doc.createElement('div')
    group.className = 'form-group'
    group.innerHTML = '<label for="deposit-phone" class="control-label">Phone number</label>'
    const input = doc.createElement('input')
    input.type = 'tel'
    input.className = 'form-control'
    input.id = 'deposit-phone'
    input.name = 'AddFoundsForm[phone]'
    input.placeholder = '0712 345 678'
    input.autocomplete = 'tel'
    input.inputMode = 'tel'
    input.required = true
    group.appendChild(input)
    const methodGroup = methodSelect.closest('.form-group')
    if (methodGroup && methodGroup.parentNode) methodGroup.parentNode.insertBefore(group, methodGroup.nextSibling)
    else methodSelect.parentNode.insertBefore(group, methodSelect.nextSibling)
  }

  const amountInput = doc.querySelector('[name="AddFoundsForm[amount]"]')
  if (amountInput) {
    amountInput.min = String(info.min_tzs || 500)
    amountInput.placeholder = `Minimum ${Number(info.min_tzs || 500).toLocaleString()} TSH`
  }

  if (info.enabled === false) {
    showDepositStatus(doc, 'Mobile money is not configured on this server yet. Add SNIPPE_API_KEY to enable deposits.', 'warning')
    const submit = doc.querySelector('#method')?.closest('form')?.querySelector('[type="submit"]')
    if (submit) submit.disabled = true
  }
}

// ─── Fetch orders and populate table ────────────────────────
async function populateOrders(doc, pathname) {
  try {
    const token = localStorage.getItem('token')
    if (!token) return

    // Trigger status update from live API in background
    await apiFetch('/api/orders/refresh', {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}` }
    }).catch(() => { })

    let statusFilter = ''
    if (pathname.endsWith('/pending')) statusFilter = 'Pending'
    else if (pathname.endsWith('/inprogress')) statusFilter = 'In progress'
    else if (pathname.endsWith('/completed')) statusFilter = 'Completed'
    else if (pathname.endsWith('/partial')) statusFilter = 'Partial'
    else if (pathname.endsWith('/processing')) statusFilter = 'Processing'
    else if (pathname.endsWith('/canceled')) statusFilter = 'Canceled'

    let url = '/api/orders'
    if (statusFilter) url += '?status=' + encodeURIComponent(statusFilter)

    const resp = await apiFetch(url, { headers: { Authorization: `Bearer ${token}` } })
    if (!resp.ok) return
    const data = await resp.json()
    if (!data.orders) return

    const tbody = doc.querySelector('#service-table tbody')
    if (!tbody) return

    tbody.innerHTML = ''

    if (data.orders.length === 0) {
      tbody.innerHTML = `<tr><td colspan="10" style="text-align: center;">No orders found</td></tr>`
      return
    }

    data.orders.forEach((order) => {
      const tr = doc.createElement('tr')
      let badgeClass = 'badge bg-warning text-dark'
      if (order.status === 'Completed') badgeClass = 'badge bg-success'
      else if (order.status === 'Canceled') badgeClass = 'badge bg-danger'
      else if (order.status === 'Pending') badgeClass = 'badge bg-secondary'
      else if (order.status === 'In progress') badgeClass = 'badge bg-info text-dark'
      else if (order.status === 'Processing') badgeClass = 'badge bg-primary'

      const dateStr = new Date(order.created_at).toLocaleString()
      const settled = ['Completed', 'Canceled', 'Partial'].includes(order.status)
      const actions = settled ? '-' : `
        <button type="button" class="btn btn-sm btn-outline-danger order-cancel" data-order-cancel="${escapeHtml(order.id)}">Cancel</button>
        <button type="button" class="btn btn-sm btn-outline-primary order-refill" data-order-refill="${escapeHtml(order.id)}">Refill</button>
      `
      tr.innerHTML = `
        <td><span class="order_id">${escapeHtml(order.id)}</span></td>
        <td><span class="tab_date">${escapeHtml(dateStr)}</span></td>
        <td><a href="${escapeHtml(safeExternalUrl(order.link))}" target="_blank" rel="noopener noreferrer" style="word-break: break-all;">${escapeHtml(order.link)}</a></td>
        <td><span>TSH ${Number(order.charge_tzs).toLocaleString()}</span></td>
        <td><span>${escapeHtml(order.start_count || '0')}</span></td>
        <td><span>${escapeHtml(order.quantity)}</span></td>
        <td><span>Service #${escapeHtml(order.service_id)}</span></td>
        <td><span>${escapeHtml(order.remains || '0')}</span></td>
        <td><span class="${badgeClass}">${escapeHtml(order.status)}</span></td>
        <td>${actions}</td>
      `
      tbody.appendChild(tr)
    })
  } catch { }
}

// ─── Calculate and replace dashboard stats ──────────────────
async function populateDashboardStats(doc) {
  try {
    const token = localStorage.getItem('token')
    if (!token) return
    const resp = await apiFetch('/api/orders', { headers: { Authorization: `Bearer ${token}` } })
    if (!resp.ok) return
    const data = await resp.json()
    if (!data.orders) return

    const ordersCount = data.orders.length
    const totalSpend = data.orders.reduce((sum, order) => sum + (order.charge_tzs || 0), 0)

    doc.querySelectorAll('.user_info, .text_info').forEach((el) => {
      const titleEl = el.querySelector('h5')
      const valEl = el.querySelector('h4')
      if (titleEl && valEl) {
        const title = titleEl.textContent.trim().toLowerCase()
        if (title === 'my orders') {
          valEl.textContent = String(ordersCount)
        } else if (title === 'spend') {
          valEl.textContent = `TSH ${totalSpend.toLocaleString()}`
        }
      }
    })
  } catch { }
}

async function populateAdminPage(doc) {
  const token = localStorage.getItem('token')
  const headers = { Authorization: `Bearer ${token}` }
  const [overviewResp, usersResp, ordersResp, depositsResp, logsResp, ticketsResp] = await Promise.all([
    apiFetch('/api/admin/overview?days=30', { headers }),
    apiFetch('/api/admin/users', { headers }),
    apiFetch('/api/admin/orders', { headers }),
    apiFetch('/api/admin/deposits', { headers }),
    apiFetch('/api/admin/audit-logs', { headers }),
    apiFetch('/api/admin/tickets', { headers }),
  ])
  const responses = [overviewResp, usersResp, ordersResp, depositsResp, logsResp, ticketsResp]
  if (responses.some((response) => !response.ok)) throw new Error('Unable to load admin data')
  const [overview, users, orders, deposits, logs, tickets] = await Promise.all(responses.map((response) => response.json()))
  const setAdminStat = (id, value) => {
    const element = doc.querySelector(`#${id}`)
    if (element) element.textContent = String(value)
  }
  setAdminStat('admin-user-count', overview.users?.total || 0)
  setAdminStat('admin-order-count', overview.orders?.total || 0)
  setAdminStat('admin-pending-count', overview.deposits?.pending_count || 0)
  setAdminStat('admin-log-count', overview.audit_events || 0)
  setAdminStat('admin-revenue', `TSH ${Number(overview.orders?.gross_charges_tzs || 0).toLocaleString()}`)
  setAdminStat('admin-provider-balance', overview.provider?.available ? `${overview.provider.balance} ${overview.provider.currency}` : 'Unavailable')
  setAdminStat('admin-ticket-count', overview.support?.open_count || 0)

  const userBody = doc.querySelector('#admin-users tbody')
  if (userBody) {
    userBody.innerHTML = users.users?.length
      ? users.users.map((user) => `<tr>
          <td>${escapeHtml(user.id)}</td>
          <td>${escapeHtml(user.username)}</td>
          <td>${escapeHtml(user.email)}</td>
          <td>TSH ${escapeHtml(Number(user.balance_tzs || 0).toLocaleString())}</td>
          <td>
            <select class="form-control admin-user-role" data-admin-user-role="${escapeHtml(user.id)}">
              ${['user', 'reseller', 'admin'].map((role) => `<option value="${role}" ${user.role === role ? 'selected' : ''}>${role}</option>`).join('')}
            </select>
          </td>
          <td>
            <select class="form-control admin-user-status" data-admin-user-status="${escapeHtml(user.id)}">
              ${['active', 'suspended'].map((status) => `<option value="${status}" ${user.status === status ? 'selected' : ''}>${status}</option>`).join('')}
            </select>
          </td>
          <td>
            <input type="number" class="form-control admin-balance-delta" data-admin-balance="${escapeHtml(user.id)}" placeholder="± TZS" style="width:110px;display:inline-block" />
            <button type="button" class="btn btn-sm btn-primary admin-balance-apply" data-admin-balance-apply="${escapeHtml(user.id)}">Apply</button>
          </td>
        </tr>`).join('')
      : '<tr><td colspan="7">No users found</td></tr>'
  }

  const orderBody = doc.querySelector('#admin-orders tbody')
  if (orderBody) {
    orderBody.innerHTML = orders.orders?.length
      ? orders.orders.map((order) => `<tr>
          <td>${escapeHtml(order.id)}</td>
          <td>${escapeHtml(order.username)}</td>
          <td>${escapeHtml(order.service_id)}</td>
          <td>${escapeHtml(order.status)}</td>
          <td>TSH ${escapeHtml(Number(order.charge_tzs || 0).toLocaleString())}</td>
          <td>${['Completed', 'Canceled', 'Partial'].includes(order.status)
            ? '-'
            : `<button type="button" class="btn btn-sm btn-outline-danger admin-order-cancel" data-admin-order-cancel="${escapeHtml(order.id)}">Cancel</button>`}</td>
        </tr>`).join('')
      : '<tr><td colspan="6">No orders found</td></tr>'
  }

  const depositBody = doc.querySelector('#admin-deposits tbody')
  if (depositBody) {
    depositBody.innerHTML = deposits.deposits?.length
      ? deposits.deposits.map((deposit) => `<tr>
          <td>${escapeHtml(deposit.id)}</td>
          <td>${escapeHtml(deposit.username)}</td>
          <td>TSH ${escapeHtml(Number(deposit.amount_tzs || 0).toLocaleString())}</td>
          <td>${escapeHtml(deposit.status)}</td>
          <td>${deposit.status === 'Pending'
            ? `<button type="button" class="btn btn-primary btn-sm" data-admin-approve="${escapeHtml(deposit.id)}">Approve</button>
               <button type="button" class="btn btn-outline-danger btn-sm" data-admin-deposit-reject="${escapeHtml(deposit.id)}">Reject</button>`
            : '-'}</td>
        </tr>`).join('')
      : '<tr><td colspan="5">No deposits found</td></tr>'
  }

  const logBody = doc.querySelector('#admin-logs tbody')
  if (logBody) {
    logBody.innerHTML = logs.logs?.length
      ? logs.logs.map((log) => `<tr><td>${escapeHtml(log.created_at)}</td><td>${escapeHtml(log.actor_username || 'System')}</td><td>${escapeHtml(log.action)}</td><td>${escapeHtml(log.entity_type || '')} ${escapeHtml(log.entity_id || '')}</td></tr>`).join('')
      : '<tr><td colspan="4">No audit logs found</td></tr>'
  }

  const ticketBody = doc.querySelector('#admin-tickets tbody')
  if (ticketBody) {
    ticketBody.innerHTML = tickets.tickets?.length
      ? tickets.tickets.map((ticket) => `<tr><td>#${escapeHtml(ticket.id)}</td><td>${escapeHtml(ticket.username)}</td><td>${escapeHtml(ticket.subject)}</td><td>${escapeHtml(ticket.status)}</td><td><select class="form-control admin-ticket-status" data-admin-ticket-status="${escapeHtml(ticket.id)}"><option ${ticket.status === 'Pending' ? 'selected' : ''}>Pending</option><option ${ticket.status === 'Answered' ? 'selected' : ''}>Answered</option><option ${ticket.status === 'Closed' ? 'selected' : ''}>Closed</option></select></td></tr>`).join('')
      : '<tr><td class="admin-empty" colspan="5">No tickets found</td></tr>'
  }
}

async function populateTickets(doc) {
  const response = await apiFetch('/api/tickets', { headers: { Authorization: `Bearer ${localStorage.getItem('token')}` } })
  if (!response.ok) throw new Error('Unable to load tickets')
  const data = await response.json()
  const history = doc.querySelector('#pills-favorite')
  if (!history) return
  history.querySelectorAll('.ticket_link, .ticket-empty').forEach((node) => node.remove())
  if (!data.tickets?.length) {
    const empty = doc.createElement('p')
    empty.className = 'ticket-empty text-center'
    empty.textContent = 'No tickets found.'
    history.appendChild(empty)
    return
  }
  data.tickets.forEach((ticket) => {
    const item = doc.createElement('div')
    item.className = `ticket_link ticket_status_${ticket.status}`
    item.innerHTML = `<div class="ticket_item"><div class="item_left text-start"><div class="ticket_icon"><i class="fas fa-ticket-alt"></i></div><div><h3>${escapeHtml(ticket.subject)}</h3><p>${escapeHtml(ticket.status)}</p></div></div><div class="item_right text-end"><p>#${escapeHtml(ticket.id)}</p><p>${escapeHtml(ticket.updated_at || ticket.created_at)}</p></div></div>`
    history.appendChild(item)
  })
}

function Page() {
  const [html, setHtml] = useState('')
  const [pendingHtml, setPendingHtml] = useState('')
  const [error, setError] = useState('')
  const [styles, setStyles] = useState([])
  const [title, setTitle] = useState('TechSMM')
  const [ready, setReady] = useState(false)
  const [bodyClass, setBodyClass] = useState('dashboard')
  const activeStyleNodes = useRef([])
  const source = useMemo(() => sourceForPath(window.location.pathname, window.location.search), [window.location.pathname, window.location.search])

  useEffect(() => {
    let cancelled = false
    setError('')
    setPendingHtml('')
    setReady(false)

    if (requiresAuthentication(window.location.pathname) && !localStorage.getItem('token')) {
      window.history.replaceState({}, '', '/')
      window.dispatchEvent(new PopStateEvent('popstate'))
      return () => { cancelled = true }
    }

    const urls = [`${SITE_ROOT}${source}`]
    if (!source.endsWith('.html') || source.split('/').length > 1) {
      const dirPath = source.replace(/\.html$/, '')
      urls.push(`${SITE_ROOT}${dirPath}/index.html`)
    }

    async function tryFetch() {
      for (const url of urls) {
        try {
          const resp = await fetch(url)
          if (resp.ok) return await resp.text()
        } catch { }
      }
      throw new Error('Page not found')
    }

    tryFetch()
      .then(async (markup) => {
        if (cancelled) return
        const closingHtml = markup.search(/<\/html>/i)
        if (closingHtml !== -1) markup = markup.slice(0, closingHtml + 7)
        // services.html carries ~14 MB of scraped catalogue rows. The live table is
        // rebuilt from /api/services, so strip the dead rows before parsing instead of
        // paying to parse, style and lay out thousands of stale <tr>s first.
        if (window.location.pathname.startsWith('/services')) {
          const open = markup.search(/<table[^>]*id=["']service-table["'][^>]*>/i)
          if (open !== -1) {
            const start = markup.indexOf('>', open) + 1
            const closeRe = /<\/table>/gi
            closeRe.lastIndex = start
            const close = closeRe.exec(markup)
            if (close) markup = markup.slice(0, start) + markup.slice(close.index)
          }
        }

        const document = new DOMParser().parseFromString(markup, 'text/html')
        const config = await loadPublicConfig()
        setTitle(titleForPath(window.location.pathname, brandName(config)))
        replaceContactPhone(document, config)
        
        let extractedClass = document.body?.getAttribute('class') || 'dashboard'
        const isLoggedIn = !!localStorage.getItem('token')
        if (isLoggedIn) {
          extractedClass = extractedClass.replace(/\bnoAuth\b/g, '').trim() || 'dashboard'
          if (!extractedClass.includes('dashboard')) extractedClass += ' dashboard'
        }
        if (localStorage.getItem('techSMMCurrentMode') === 'night') {
          if (!extractedClass.includes('nightmode')) extractedClass += ' nightmode'
        }
        setBodyClass(extractedClass)
        document.body.className = extractedClass

        document.querySelectorAll('script').forEach((node) => node.remove())

        // Fix "Sign in" links on signup/index pages — they point to services.html but should go to /
        document.body.querySelectorAll('a[href]').forEach((node) => {
          const original = node.getAttribute('href')
          const label = node.textContent.trim().toLowerCase()
          const hrefNorm = original.replace(/^\/+(?:techsmm\.com\/)?/i, '/').replace(/\.html$/i, '')

          // "Sign in" on signup or index → go to / (login form is on index)
          if ((label === 'sign in' || label === 'log in') && (hrefNorm === '/services' || hrefNorm.includes('services'))) {
            node.setAttribute('href', '/')
            return
          }

          // "Sign up" on index → go to /signup
          if ((label === 'sign up' || label === 'register') && (hrefNorm.includes('signup') || hrefNorm.includes('register'))) {
            node.setAttribute('href', '/signup')
            return
          }

          const normalized = label === 'terms & conditions' || label === 'privacy policy'
            ? '/terms'
            : normalizeRoute(original)
          if (normalized !== original) node.setAttribute('href', normalized)
        })

        document.body.querySelectorAll('img[src],script[src],source[src],video[src],audio[src],iframe[src]').forEach((node) => {
          const original = node.getAttribute('src')
          const local = localAsset(original)
          if (local !== original) node.setAttribute('src', local)
        })

        // Replace hardcoded user data with actual logged-in user info
        const user = await fetchCurrentUser()
        if (requiresAuthentication(window.location.pathname) && !user) {
          localStorage.removeItem('token')
          window.history.replaceState({}, '', '/')
          window.dispatchEvent(new PopStateEvent('popstate'))
          return
        }
        if (isAdminPath(window.location.pathname) && user.role !== 'admin') {
          window.history.replaceState({}, '', '/dashboard')
          window.dispatchEvent(new PopStateEvent('popstate'))
          return
        }
        if (user) replaceHardcodedData(document, user)

        const pathname = window.location.pathname

        const stylesheetUrls = [...document.querySelectorAll('link[rel="stylesheet"]')]
          .map((link) => localAsset(link.getAttribute('href')))
          .filter(Boolean)
        // Inject Bootstrap CSS if not already present (needed for grid/layout)
        const hasBootstrap = stylesheetUrls.some((u) => u.includes('bootstrap.min.css'))
        if (!hasBootstrap) {
          stylesheetUrls.unshift('/site/cdnjs.cloudflare.com/ajax/libs/twitter-bootstrap/3.3.7/css/bootstrap.min.css')
        }
        const inlineStyles = [...document.querySelectorAll('style')].map((style) => style.textContent)
        setStyles([...stylesheetUrls, ...inlineStyles.map((value) => `inline:${value}`)])
        setPendingHtml(document.body?.innerHTML || markup)
      })
      .catch((reason) => !cancelled && setError(`Page not found: ${source} (${reason.message || reason})`))
    return () => { cancelled = true }
  }, [source])

  useEffect(() => {
    document.title = title
    const added = []
    const waitForStyles = []
    styles.forEach((value) => {
      if (value.startsWith('inline:')) {
        const node = document.createElement('style')
        node.textContent = value.slice(7)
        document.head.appendChild(node)
        added.push(node)
      } else {
        const node = document.createElement('link')
        node.rel = 'stylesheet'
        node.href = value
        waitForStyles.push(new Promise((resolve) => {
          const timeout = window.setTimeout(resolve, 5000)
          node.onload = () => { window.clearTimeout(timeout); resolve() }
          node.onerror = () => { window.clearTimeout(timeout); resolve() }
        }))
        document.head.appendChild(node)
        added.push(node)
      }
    })
    if (!pendingHtml) return () => added.forEach((node) => node.remove())

    const imageUrls = [...new DOMParser()
      .parseFromString(pendingHtml, 'text/html')
      .querySelectorAll('img[src]')]
      .map((node) => node.getAttribute('src'))
      .filter(Boolean)
    const waitForImages = imageUrls.map((url) => new Promise((resolve) => {
      const image = new Image()
      const timeout = window.setTimeout(resolve, 5000)
      image.onload = () => { window.clearTimeout(timeout); resolve() }
      image.onerror = () => { window.clearTimeout(timeout); resolve() }
      image.src = url
    }))
    let active = true
    let committed = false
    Promise.all([...waitForStyles, ...waitForImages]).then(() => {
      if (active) {
        const previous = activeStyleNodes.current
        setHtml(pendingHtml)
        setReady(true)
        activeStyleNodes.current = added
        committed = true
        previous.forEach((node) => node.remove())
      }
    })
    return () => {
      active = false
      if (!committed) added.forEach((node) => node.remove())
    }
  }, [styles, title, pendingHtml])

  useEffect(() => () => {
    activeStyleNodes.current.forEach((node) => node.remove())
  }, [])

  function toggleTheme() {
    setBodyClass((prev) => {
      const isNight = prev.includes('nightmode')
      const next = isNight ? prev.replace(/\s*nightmode/, '').trim() : `${prev} nightmode`
      if (next.includes('nightmode')) {
        localStorage.setItem('techSMMCurrentMode', 'night')
      } else {
        localStorage.removeItem('techSMMCurrentMode')
      }
      document.body.classList.toggle('nightmode', next.includes('nightmode'))
      return next
    })
  }

  function navigate(event) {
    const anchor = event.target.closest('a')
    if (!anchor) return
    const href = anchor.getAttribute('href')
    if (!href || href.startsWith('#') || href.startsWith('mailto:') || href.startsWith('tel:') || href.startsWith('javascript:') || /^https?:\/\//i.test(href)) return
    event.preventDefault()
    const target = normalizeRoute(href)
    if (!target) return
    window.history.pushState({}, '', target)
    window.dispatchEvent(new PopStateEvent('popstate'))
  }

  // After HTML renders, intercept forms and inject auth bridge
  useEffect(() => {
    if (!ready) return
    const page = document.querySelector('.mirrored-page')
    if (!page) return

    let userHydrationActive = true
    fetchCurrentUser().then((user) => {
      if (userHydrationActive && user) replaceHardcodedData(document, user)
    })

    const pathname = window.location.pathname
    const hydrate = (task) => task.catch((error) => console.warn('Background page data load failed:', error.message))
    hydrate(replacePricesWithTZS(document))
    if (pathname === '/' || pathname === '') hydrate(setupDynamicOrderForm(document))
    if (pathname.includes('/addfunds')) hydrate(populateDeposits(document))
    if (pathname.startsWith('/orders')) hydrate(populateOrders(document, pathname))
    if (pathname.includes('/dashboard')) hydrate(populateDashboardStats(document))
    if (isAdminPath(pathname)) hydrate(populateAdminPage(document))
    if (pathname.startsWith('/tickets')) hydrate(populateTickets(document))
    if (pathname.startsWith('/updates')) hydrate(populateUpdates(document, pathname))
    if (pathname.startsWith('/api-dashboard') || pathname === '/api') hydrate(populateApiDashboard(document))
    if (pathname.startsWith('/account')) hydrate(populateAccountPage(document))
    if (pathname.startsWith('/services')) hydrate(populateServicesPage(document))

    // Global toggle helpers
    window.toggleSidebar = function () {
      const mainContainer = document.getElementById('main_container')
      if (mainContainer) mainContainer.classList.toggle('toogle_sidebar')
    }

    window.toggleThemeMode = function () {
      toggleTheme()
    }

    window.navToggleMob = function () {
      const mobileNav = document.getElementById('navMob')
      if (mobileNav) mobileNav.classList.toggle('active')
    }

    function closeAllOffcanvas() {
      document.querySelectorAll('.offcanvas.show').forEach((oc) => oc.classList.remove('show'))
    }

    function handlePageClick(e) {
      if (e.target.closest('.day_night_btn')) {
        e.preventDefault()
        e.stopPropagation()
        toggleTheme()
        return
      }
      if (e.target.closest('.sidebar_menu_icon, .close_btn_phone, .mob_bg_closer_sidebar')) {
        e.preventDefault()
        e.stopPropagation()
        window.toggleSidebar()
        return
      }
      const offcanvasBtn = e.target.closest('[data-bs-toggle="offcanvas"]')
      if (offcanvasBtn) {
        e.preventDefault()
        e.stopPropagation()
        const target = offcanvasBtn.getAttribute('data-bs-target')
        const offcanvas = target && document.querySelector(target)
        if (!offcanvas) return
        const isOpen = offcanvas.classList.contains('show')
        closeAllOffcanvas()
        if (!isOpen) {
          offcanvas.classList.add('show')
        }
        return
      }
      if (e.target.closest('.offcanvas .btn-close')) {
        e.preventDefault()
        closeAllOffcanvas()
        return
      }
      const approveButton = e.target.closest('[data-admin-approve]')
      if (approveButton) {
        e.preventDefault()
        e.stopPropagation()
        approveButton.disabled = true
        apiFetch(`/api/admin/deposit/${approveButton.dataset.adminApprove}/approve`, {
          method: 'POST',
          headers: { Authorization: 'Bearer ' + localStorage.getItem('token') },
        })
          .then((response) => response.json())
          .then((data) => data.error ? alert(data.error) : populateAdminPage(document))
          .catch((error) => alert('Approval error: ' + error.message))
        return
      }

      const rejectButton = e.target.closest('[data-admin-deposit-reject]')
      if (rejectButton) {
        e.preventDefault()
        e.stopPropagation()
        rejectButton.disabled = true
        apiFetch(`/api/admin/deposit/${rejectButton.dataset.adminDepositReject}/reject`, {
          method: 'POST',
          headers: { Authorization: 'Bearer ' + localStorage.getItem('token') },
        })
          .then((response) => response.json())
          .then((data) => data.error ? alert(data.error) : populateAdminPage(document))
          .catch((error) => alert('Rejection error: ' + error.message))
        return
      }

      const adminOrderCancel = e.target.closest('[data-admin-order-cancel]')
      if (adminOrderCancel) {
        e.preventDefault()
        e.stopPropagation()
        if (!window.confirm('Cancel this order and refund the customer?')) return
        adminOrderCancel.disabled = true
        apiFetch(`/api/admin/orders/${adminOrderCancel.dataset.adminOrderCancel}/cancel`, {
          method: 'POST',
          headers: { Authorization: 'Bearer ' + localStorage.getItem('token') },
        })
          .then((response) => response.json())
          .then((data) => data.error ? alert(data.error) : populateAdminPage(document))
          .catch((error) => alert('Cancel error: ' + error.message))
        return
      }

      const balanceApply = e.target.closest('[data-admin-balance-apply]')
      if (balanceApply) {
        e.preventDefault()
        e.stopPropagation()
        const userId = balanceApply.dataset.adminBalanceApply
        const input = document.querySelector(`[data-admin-balance="${userId}"]`)
        const delta = Number(input?.value)
        if (!Number.isFinite(delta) || delta === 0) { alert('Enter a non-zero adjustment'); return }
        apiFetch(`/api/admin/users/${userId}`, {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + localStorage.getItem('token') },
          body: JSON.stringify({ balance_delta: delta }),
        })
          .then((response) => response.json())
          .then((data) => data.error ? alert(data.error) : populateAdminPage(document))
          .catch((error) => alert('Balance error: ' + error.message))
        return
      }

      const orderCancel = e.target.closest('[data-order-cancel]')
      if (orderCancel) {
        e.preventDefault()
        e.stopPropagation()
        if (!window.confirm('Cancel this order? The amount will be refunded to your balance.')) return
        orderCancel.disabled = true
        apiFetch(`/api/order/${orderCancel.dataset.orderCancel}/cancel`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + localStorage.getItem('token') },
        })
          .then((response) => response.json())
          .then((data) => data.error ? alert(data.error) : populateOrders(document, window.location.pathname))
          .catch((error) => alert('Cancel error: ' + error.message))
        return
      }

      const orderRefill = e.target.closest('[data-order-refill]')
      if (orderRefill) {
        e.preventDefault()
        e.stopPropagation()
        orderRefill.disabled = true
        apiFetch(`/api/order/${orderRefill.dataset.orderRefill}/refill`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + localStorage.getItem('token') },
        })
          .then((response) => response.json())
          .then((data) => data.error ? alert(data.error) : alert('Refill requested.'))
          .catch((error) => alert('Refill error: ' + error.message))
        return
      }
      const ticketStatus = e.target.closest('[data-admin-ticket-status]')
      if (ticketStatus) {
        e.preventDefault()
        e.stopPropagation()
        apiFetch(`/api/admin/tickets/${ticketStatus.dataset.adminTicketStatus}/status`, {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + localStorage.getItem('token') },
          body: JSON.stringify({ status: ticketStatus.value }),
        })
          .then((response) => response.json())
          .then((data) => { if (data.error) alert(data.error) })
          .catch((error) => alert('Ticket update error: ' + error.message))
        return
      }
      const adminLogout = e.target.closest('[data-admin-logout]')
      if (adminLogout) {
        e.preventDefault()
        localStorage.removeItem('token')
        window.history.pushState({}, '', '/')
        window.dispatchEvent(new PopStateEvent('popstate'))
        return
      }
      const mobileNavLink = e.target.closest('#navMob a[href]')
      if (mobileNavLink) {
        document.getElementById('navMob')?.classList.remove('active')
        return
      }
      const menuLink = e.target.closest('.offcanvas .user_menu__item')
      if (menuLink) {
        e.preventDefault()
        e.stopPropagation()
        const href = menuLink.getAttribute('href')
        closeAllOffcanvas()
        if (href === '/logout') {
          localStorage.removeItem('token')
          window.history.pushState({}, '', '/')
          window.dispatchEvent(new PopStateEvent('popstate'))
        } else if (href) {
          window.history.pushState({}, '', href)
          window.dispatchEvent(new PopStateEvent('popstate'))
        }
        return
      }
    }
    page.addEventListener('click', handlePageClick, true)

    const showMoreBtn = document.getElementById('showMore')
    if (showMoreBtn) {
      showMoreBtn.onclick = function (e) {
        e.preventDefault()
        const moreMenu = document.getElementById('more_menu')
        if (moreMenu) moreMenu.classList.toggle('active_more_menu')
      }
    }

    page.querySelectorAll('[data-bs-toggle="pill"]').forEach(function (btn) {
      btn.addEventListener('click', function () {
        const target = btn.getAttribute('data-bs-target')
        if (!target) return
        const tabContainer = btn.closest('.nav')
        if (tabContainer) {
          tabContainer.querySelectorAll('.nav-link').forEach(function (link) {
            link.classList.remove('active')
          })
        }
        btn.classList.add('active')
        const tabContent = btn.closest('.tab-content') || document.querySelector(target)?.closest('.tab-content')
        if (tabContent) {
          tabContent.querySelectorAll('.tab-pane').forEach(function (pane) {
            pane.classList.remove('show', 'active')
          })
        }
        const pane = document.querySelector(target)
        if (pane) pane.classList.add('show', 'active')
      })
    })

    // Admin: role and status selects
    function handleAdminUserChange(e) {
      const roleSelect = e.target.closest('[data-admin-user-role]')
      const statusSelect = e.target.closest('[data-admin-user-status]')
      const select = roleSelect || statusSelect
      if (!select) return
      const userId = roleSelect ? roleSelect.dataset.adminUserRole : statusSelect.dataset.adminUserStatus
      const body = roleSelect ? { role: select.value } : { status: select.value }
      apiFetch(`/api/admin/users/${userId}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + localStorage.getItem('token') },
        body: JSON.stringify(body),
      })
        .then((response) => response.json())
        .then((data) => { if (data.error) alert(data.error) })
        .catch((error) => alert('Update error: ' + error.message))
    }
    page.addEventListener('change', handleAdminUserChange, true)

    page.querySelectorAll('[data-bs-toggle="collapse"]').forEach(function (btn) {      btn.addEventListener('click', function (e) {
        e.preventDefault()
        const target = btn.getAttribute('data-bs-target')
        if (!target) return
        const pane = document.querySelector(target)
        if (!pane) return
        const isOpen = pane.classList.contains('show')
        const parent = btn.closest('.accordion') || btn.closest('.accordion flush')
        if (parent) {
          parent.querySelectorAll('.accordion-collapse').forEach(function (c) {
            c.classList.remove('show')
          })
          parent.querySelectorAll('.accordion-button').forEach(function (b) {
            b.classList.add('collapsed')
            b.setAttribute('aria-expanded', 'false')
          })
        }
        if (!isOpen) {
          pane.classList.add('show')
          btn.classList.remove('collapsed')
          btn.setAttribute('aria-expanded', 'true')
        }
      })
    })

    // Intercept all form submissions — route to backend API
    function handleFormSubmit(e) {
      const form = e.target
      if (!form || form.tagName !== 'FORM') return
      e.preventDefault()
      e.stopPropagation()

      const action = (form.getAttribute('action') || '').toLowerCase()
      const fields = {}
      new FormData(form).forEach((val, key) => { fields[key] = val })
      const pathname = window.location.pathname

      // Signup form
      if (action.includes('signup') || fields['RegistrationForm[login]'] !== undefined) {
        const username = fields['RegistrationForm[login]'] || ''
        const email = fields['RegistrationForm[email]'] || ''
        const password = fields['RegistrationForm[password]'] || ''
        const password_confirmation = fields['RegistrationForm[password_again]'] || ''
        apiFetch('/api/register', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ username, email, password, password_confirmation }),
        })
          .then((r) => r.json())
          .then((data) => {
            if (data.token) {
              localStorage.setItem('token', data.token)
              window.location.assign('/')
            } else {
              alert(data.error || 'Registration failed')
            }
          })
          .catch((err) => alert('Error: ' + err.message))
        return
      }

      // Login form
      if (action.includes('login') || action.includes('services') || fields['LoginForm[username]'] !== undefined) {
        const email = fields['LoginForm[username]'] || ''
        const password = fields['LoginForm[password]'] || ''
        apiFetch('/api/login', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ email, password }),
        })
          .then((r) => r.json().then((data) => ({ ok: r.ok, data })))
          .then(({ ok, data }) => {
            if (data.requires_2fa) {
              const code = window.prompt('Enter the 6-digit code from your authenticator app:')
              if (!code) return
              return apiFetch('/api/login', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ email, password, totp_code: code.trim() }),
              })
                .then((r) => r.json().then((payload) => ({ ok: r.ok, payload })))
                .then(({ ok: secondOk, payload }) => {
                  if (secondOk && payload.token) {
                    localStorage.setItem('token', payload.token)
                    window.location.assign('/')
                  } else {
                    alert(payload.error || 'Login failed')
                  }
                })
            }
            if (ok && data.token) {
              localStorage.setItem('token', data.token)
              window.location.assign('/')
            } else if (!data.requires_2fa) {
              alert(data.error || 'Login failed')
            }
          })
          .catch((err) => alert('Error: ' + err.message))
        return
      }

      // Password reset request
      if (fields['ResetPasswordForm[email]'] !== undefined || action.includes('resetpassword')) {
        const email = fields['ResetPasswordForm[email]'] || fields['email'] || ''
        if (!email) { alert('Enter your email address'); return }
        apiFetch('/api/auth/forgot-password', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ email }),
        })
          .then((r) => r.json())
          .then((data) => {
            if (data.error) return alert(data.error)
            alert(data.message || 'If that account exists, a reset link has been sent to its email address.')
          })
          .catch((err) => alert('Reset error: ' + err.message))
        return
      }

      // Add Funds form
      if (fields['AddFoundsForm[amount]'] !== undefined || pathname.includes('addfunds')) {
        const amount = Number(fields['AddFoundsForm[amount]'])
        const methodSelect = document.querySelector('#method')
        const method = fields['AddFoundsForm[type]'] || methodSelect?.value || 'snippe'
        const phone = fields['AddFoundsForm[phone]'] || document.querySelector('#deposit-phone')?.value || ''
        const token = localStorage.getItem('token')
        if (!token) {
          alert('Not authenticated')
          return
        }
        if (!phone.trim()) {
          alert('Enter the mobile money number that will pay for this deposit.')
          return
        }
        showDepositStatus(document, 'Sending payment request…', 'info')
        apiFetch('/api/deposit', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'Authorization': 'Bearer ' + token
          },
          body: JSON.stringify({ amount, method, phone })
        })
          .then(async (r) => {
            const data = await r.json().catch(() => ({}))
            if (!r.ok || data.error) {
              showDepositStatus(document, data.error || 'Deposit failed.', 'danger')
              return
            }
            if (data.payment_url) {
              showDepositStatus(document, 'Redirecting to the secure payment page…', 'info')
              window.location.href = data.payment_url
              return
            }
            showDepositStatus(
              document,
              `Deposit #${data.deposit_id} created. Approve the USSD prompt on ${data.phone} to pay TSH ${Number(data.amount_tzs).toLocaleString()}.`,
              'info'
            )
            pollDepositStatus(document, data.deposit_id, token)
          })
          .catch((err) => showDepositStatus(document, 'Deposit error: ' + err.message, 'danger'))
        return
      }

      // Mass order form
      if (fields['MassOrderForm[orders]'] !== undefined) {
        const orders = fields['MassOrderForm[orders]'] || ''
        const token = localStorage.getItem('token')
        if (!token) { alert('Not authenticated'); return }
        apiFetch('/api/mass-order', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer ' + token },
          body: JSON.stringify({ orders }),
        })
          .then((r) => r.json())
          .then((data) => {
            if (data.error) return alert(data.error)
            const failed = (data.results || []).filter((r) => !r.ok)
            alert(`Placed ${data.placed} order(s).${failed.length ? `\n\nFailed:\n${failed.map((f) => `#${f.service_id}: ${f.error}`).join('\n')}` : ''}`)
            window.location.reload()
          })
          .catch((err) => alert('Mass order error: ' + err.message))
        return
      }

      // Two-factor: generate a secret
      if (action.includes('2fa/generate') || form.getAttribute('id') === '2fa-generate-form') {
        const token = localStorage.getItem('token')
        apiFetch('/api/account/2fa/generate', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token },
        })
          .then((r) => r.json())
          .then((data) => {
            if (data.error) return alert(data.error)
            const secret = window.prompt('Add this secret to your authenticator app, then enter the 6-digit code:', data.secret)
            if (!secret) return
            const code = window.prompt('Enter the 6-digit code from your authenticator app:')
            if (!code) return
            apiFetch('/api/account/2fa/approve', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token },
              body: JSON.stringify({ code: code.trim() }),
            })
              .then((r) => r.json())
              .then((result) => alert(result.error || 'Two-factor authentication enabled.'))
              .catch((err) => alert('2FA error: ' + err.message))
          })
          .catch((err) => alert('2FA error: ' + err.message))
        return
      }

      // Two-factor: approve with a code
      if (action.includes('2fa/approve') || form.getAttribute('id') === '2fa-approve-form') {
        const code = fields['code'] || document.querySelector('#code')?.value || ''
        const token = localStorage.getItem('token')
        apiFetch('/api/account/2fa/approve', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token },
          body: JSON.stringify({ code: String(code).trim() }),
        })
          .then((r) => r.json())
          .then((result) => alert(result.error || 'Two-factor authentication enabled.'))
          .catch((err) => alert('2FA error: ' + err.message))
        return
      }

      // Child panel (reseller account) form
      if (fields['CreateOrderForm[username]'] !== undefined) {
        const username = fields['CreateOrderForm[username]'] || ''
        const password = fields['CreateOrderForm[password]'] || ''
        const passwordConfirmation = fields['CreateOrderForm[password_confirm]'] || fields['CreateOrderForm[password_confirmation]'] || ''
        const domain = fields['CreateOrderForm[domain]'] || ''
        const currency = fields['CreateOrderForm[currency]'] || 'TZS'
        const emailField = document.querySelector('#createorderform-email')
        const email = fields['CreateOrderForm[email]'] || emailField?.value || ''
        const token = localStorage.getItem('token')
        if (!token) { alert('Not authenticated'); return }
        if (!email) { alert('Enter an email address for the panel account'); return }
        apiFetch('/api/child-panels', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer ' + token },
          body: JSON.stringify({
            username,
            email,
            password,
            password_confirmation: passwordConfirmation,
            domain,
            currency,
          }),
        })
          .then((r) => r.json())
          .then((data) => {
            if (data.error) return alert(data.error)
            alert(`Panel account "${data.username}" created (${data.email}).`)
            form.reset()
          })
          .catch((err) => alert('Child panel error: ' + err.message))
        return
      }

      // Generate account API key
      if (action.includes('newkey')) {
        const token = localStorage.getItem('token')
        apiFetch('/api/account/api-key', {
          method: 'POST',
          headers: { Authorization: 'Bearer ' + token },
        })
          .then((r) => r.json())
          .then((data) => {
            if (data.error) return alert(data.error)
            const keyField = document.querySelector('#api_key')
            if (keyField) keyField.value = data.api_key
            alert('New API key generated. Store it securely.')
          })
          .catch((err) => alert('API key error: ' + err.message))
        return
      }

      // Revoke account API key
      if (action.includes('revoke') || action.includes('deletekey')) {
        const token = localStorage.getItem('token')
        apiFetch('/api/account/api-key', {
          method: 'DELETE',
          headers: { Authorization: 'Bearer ' + token },
        })
          .then((r) => r.json())
          .then((data) => data.error ? alert(data.error) : alert('API key revoked'))
          .catch((err) => alert('API key error: ' + err.message))
        return
      }

      // Save account language or timezone
      if (fields['SettingsFrom[lang]'] !== undefined || fields['SettingsFrom[timezone]'] !== undefined) {
        const token = localStorage.getItem('token')
        const language = fields['SettingsFrom[lang]'] || document.querySelector('#language')?.value || 'en'
        const timezone = Number(fields['SettingsFrom[timezone]'] || document.querySelector('#timezone')?.value || 10800)
        apiFetch('/api/account/preferences', {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token },
          body: JSON.stringify({ language, timezone }),
        })
          .then((r) => r.json())
          .then((data) => data.error ? alert(data.error) : alert('Account preferences saved'))
          .catch((err) => alert('Preferences error: ' + err.message))
        return
      }

      // Change account password
      if (fields['SettingsFrom[current_password]'] !== undefined) {
        const token = localStorage.getItem('token')
        apiFetch('/api/account/password', {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token },
          body: JSON.stringify({
            current_password: fields['SettingsFrom[current_password]'],
            password: fields['SettingsFrom[password]'],
            confirm_password: fields['SettingsFrom[confirm_password]'],
          }),
        })
          .then((r) => r.json())
          .then((data) => {
            if (data.error) return alert(data.error)
            if (data.token) localStorage.setItem('token', data.token)
            alert('Password changed successfully')
          })
          .catch((err) => alert('Password change error: ' + err.message))
        return
      }

      // Change account email
      if (fields['ChangeEmailForm[email]'] !== undefined) {
        const token = localStorage.getItem('token')
        apiFetch('/api/account/email', {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token },
          body: JSON.stringify({
            email: fields['ChangeEmailForm[email]'],
            password: fields['ChangeEmailForm[password]'],
          }),
        })
          .then((r) => r.json())
          .then((data) => data.error ? alert(data.error) : alert('Email changed successfully'))
          .catch((err) => alert('Email change error: ' + err.message))
        return
      }

      // Create support ticket
      if (form.getAttribute('id') === 'ticketsend') {
        const subject = fields['TicketForm[subject]'] || document.querySelector('#subject')?.value || 'Other'
        const message = document.querySelector('#message')?.value?.trim() || fields['TicketForm[message]'] || ''
        const orderValue = document.querySelector('#orderid')?.value?.trim() || ''
        const relatedOrderId = orderValue.split(',')[0].trim()
        const token = localStorage.getItem('token')
        apiFetch('/api/tickets', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token },
          body: JSON.stringify({ subject, category: subject, message, related_order_id: relatedOrderId || undefined }),
        })
          .then((response) => response.json())
          .then((data) => {
            if (data.error) return alert(data.error)
            alert(`Ticket #${data.ticket_id} submitted successfully`)
            form.reset()
            populateTickets(document).catch(() => {})
          })
          .catch((error) => alert('Ticket submission error: ' + error.message))
        return
      }

      // New Order form
      if (fields['OrderForm[service]'] !== undefined || fields['service_id'] !== undefined || form.getAttribute('id') === 'order-form') {
        const service_id = fields['OrderForm[service]'] || fields['service_id']
        const link = fields['OrderForm[link]'] || fields['link']
        const quantity = Number(fields['OrderForm[quantity]'] || fields['quantity'])
        const token = localStorage.getItem('token')
        if (!token) {
          alert('Not authenticated')
          return
        }
        apiFetch('/api/order', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'Authorization': 'Bearer ' + token
          },
          body: JSON.stringify({ service_id, link, quantity })
        })
          .then((r) => r.json())
          .then((data) => {
            if (data.error) {
              alert(data.error)
            } else {
              alert(`Order placed successfully! Order ID: ${data.order_id}`)
              window.location.reload()
            }
          })
          .catch((err) => alert('Order placement error: ' + err.message))
        return
      }
    }

    page.addEventListener('submit', handleFormSubmit, true)
    return () => {
      userHydrationActive = false
      page.removeEventListener('submit', handleFormSubmit, true)
      page.removeEventListener('click', handlePageClick, true)
      page.removeEventListener('change', handleAdminUserChange, true)
    }
  }, [ready, html])

  if (error && !html) return <main className="react-error"><h1>TechSMM</h1><p>{error}</p><a href="/">Return home</a></main>
  if (!html) return <main className="page-loading" aria-label="Loading page" />
  return <div id="body" aria-busy={!ready} className={`mirrored-page ${bodyClass}`} onClick={navigate} dangerouslySetInnerHTML={{ __html: html }} />
}

// Clean ugly URLs on load — redirect /techsmm.com/services.html/foo to /foo
function cleanUrl() {
  const p = window.location.pathname
  let cleaned = p.replace(/^\/techsmm\.com\/services\.html\//i, '/')
  cleaned = cleaned.replace(/^\/techsmm\.com\//i, '/')
  cleaned = cleaned.replace(/\.html$/i, '')
  if (cleaned !== p) {
    window.history.replaceState({}, '', cleaned + window.location.search)
  }
}

function App() {
  const [, refresh] = useState(0)
  useEffect(() => {
    if (!document.querySelector('script[data-techsmm-iconify]')) {
      const script = document.createElement('script')
      script.src = '/site/code.iconify.design/iconify-icon/1.0.7/iconify-icon.min.js'
      script.defer = true
      script.dataset.techsmmIconify = 'true'
      document.head.appendChild(script)
    }

    cleanUrl()
    const update = () => refresh((value) => value + 1)
    window.addEventListener('popstate', update)
    return () => window.removeEventListener('popstate', update)
  }, [])
  return <Page />
}

createRoot(document.getElementById('root')).render(<App />)
