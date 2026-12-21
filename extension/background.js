// Orbi browser extension: lets Orbi (Dreamwalker) read and use web pages in THIS browser, with your logins.
// It talks only to Dreamwalker on this computer (ws://127.0.0.1:47613). Dreamwalker accepts only this extension:
// the manifest's "key" pins its id, and the browser puts that id in the connection's Origin, which pages can't fake.
//
// Reading uses the page itself (the real buttons, links and boxes, by id). Clicking and typing go through
// chrome.debugger (real, trusted mouse and key events at the element's exact spot), so sites that ignore
// scripted events still work. While it acts, the browser shows "Orbi started debugging this browser".

const SERVER = 'ws://127.0.0.1:47613'
let ws = null
let focusedAt = Date.now()

function browserName() {
  const ua = navigator.userAgent
  if (/ OPR\//.test(ua)) return 'opera'
  if (/ Edg\//.test(ua)) return 'edge'
  if (navigator.brave) return 'brave'
  return 'chrome'
}

function send(m) {
  if (ws && ws.readyState === 1) ws.send(JSON.stringify(m))
}

function connect() {
  if (ws && ws.readyState <= 1) return
  try {
    ws = new WebSocket(SERVER)
  } catch {
    return
  }
  ws.onopen = () => send({ type: 'hello', browser: browserName(), focusedAt })
  ws.onmessage = (e) => handle(e.data)
  ws.onclose = () => {
    ws = null
    setTimeout(connect, 3000)
  }
  ws.onerror = () => {}
}

// WebSocket traffic keeps the service worker alive (Chrome 116+); the alarm wakes it if it was stopped anyway.
setInterval(() => send({ type: 'ping' }), 20000)
chrome.alarms.create('orbi', { periodInMinutes: 0.5 })
chrome.alarms.onAlarm.addListener(connect)
chrome.runtime.onStartup.addListener(connect)
chrome.runtime.onInstalled.addListener(connect)
// "The browser I'm using" = the one focused last.
chrome.windows.onFocusChanged.addListener((w) => {
  if (w === chrome.windows.WINDOW_ID_NONE) return
  focusedAt = Date.now()
  send({ type: 'focus', focusedAt })
})
connect()

async function handle(raw) {
  let m
  try {
    m = JSON.parse(raw)
  } catch {
    return
  }
  if (!m || !m.id || !OPS[m.op]) return
  let r
  try {
    r = await OPS[m.op](m)
  } catch (e) {
    r = { ok: false, error: String((e && e.message) || e) }
  }
  send({ type: 'reply', id: m.id, ...r })
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

async function target(m) {
  if (m.tab) return chrome.tabs.get(m.tab)
  const [t] = await chrome.tabs.query({ active: true, lastFocusedWindow: true })
  if (!t) throw new Error('No open tab in this browser.')
  return t
}

async function inPage(tabId, func, args) {
  const [r] = await chrome.scripting.executeScript({ target: { tabId }, func, args })
  return r && r.result
}

// After a click or Enter: if a page load started, wait for it (max 10 s), else give the page a moment.
async function settle(tabId) {
  const t0 = Date.now()
  await sleep(500)
  for (;;) {
    const t = await chrome.tabs.get(tabId).catch(() => null)
    if (!t || t.status === 'complete' || Date.now() - t0 > 10000) return t
    await sleep(250)
  }
}

// Tabs and popups a click opened (a "Sign in with Google" popup is a new window).
async function watchNewTabs(run) {
  const opened = []
  const onCreated = (t) => opened.push(t.id)
  chrome.tabs.onCreated.addListener(onCreated)
  try {
    const r = await run()
    if (opened.length) {
      const t = await settle(opened[opened.length - 1])
      if (t) r.openedTab = { tab: t.id, title: t.title, url: t.url }
    }
    return r
  } finally {
    chrome.tabs.onCreated.removeListener(onCreated)
  }
}

// ── chrome.debugger: real input ───────────────────────────────────────────────────────────────
const attached = new Set()
const detachTimers = {}
chrome.debugger.onDetach.addListener((src) => attached.delete(src.tabId))
async function attach(tabId) {
  if (!attached.has(tabId)) {
    await chrome.debugger.attach({ tabId }, '1.3')
    attached.add(tabId)
  }
  clearTimeout(detachTimers[tabId])
  // Let go after a minute of quiet, so the "debugging this browser" bar goes away.
  detachTimers[tabId] = setTimeout(() => {
    attached.delete(tabId)
    chrome.debugger.detach({ tabId }).catch(() => {})
  }, 60000)
}
const cdp = (tabId, method, params) => chrome.debugger.sendCommand({ tabId }, method, params)
async function realClick(tabId, x, y) {
  await attach(tabId)
  await cdp(tabId, 'Input.dispatchMouseEvent', { type: 'mouseMoved', x, y })
  await cdp(tabId, 'Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', clickCount: 1 })
  await cdp(tabId, 'Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', clickCount: 1 })
}
async function realKey(tabId, key) {
  const k = { Enter: [13, '\r'], Backspace: [8, ''] }[key]
  await attach(tabId)
  const base = { key, code: key, windowsVirtualKeyCode: k[0], nativeVirtualKeyCode: k[0] }
  await cdp(tabId, 'Input.dispatchKeyEvent', { type: k[1] ? 'keyDown' : 'rawKeyDown', text: k[1] || undefined, ...base })
  await cdp(tabId, 'Input.dispatchKeyEvent', { type: 'keyUp', ...base })
}

// ── Functions that run INSIDE the page (self-contained: no outside variables) ──────────────────
function pageRead(scroll) {
  if (scroll === 'down') window.scrollBy(0, innerHeight * 0.85)
  if (scroll === 'up') window.scrollBy(0, -innerHeight * 0.85)
  const SEL =
    'a[href],button,input:not([type=hidden]),textarea,select,summary,[role=button],[role=link],[role=tab],[role=menuitem],' +
    '[role=checkbox],[role=radio],[role=option],[role=switch],[role=combobox],[role=textbox],[role=searchbox],' +
    '[contenteditable=""],[contenteditable=true],[onclick]'
  const clean = (s) => String(s || '').replace(/\s+/g, ' ').trim()
  const found = []
  const walk = (root) => {
    root.querySelectorAll('[data-orbi-id]').forEach((e) => e.removeAttribute('data-orbi-id'))
    root.querySelectorAll(SEL).forEach((e) => found.push(e))
    root.querySelectorAll('*').forEach((e) => e.shadowRoot && walk(e.shadowRoot))
  }
  walk(document)
  const kept = new Set()
  const out = []
  for (const e of found) {
    const r = e.getBoundingClientRect()
    if (r.width < 2 || r.height < 2) continue
    const st = getComputedStyle(e)
    if (st.visibility === 'hidden') continue
    const tag = e.tagName.toLowerCase()
    const role = e.getAttribute('role')
    const type = (e.getAttribute('type') || '').toLowerCase()
    const editable = tag === 'textarea' || tag === 'select' || e.isContentEditable || (tag === 'input' && !['button', 'submit', 'reset', 'checkbox', 'radio', 'image'].includes(type))
    // A link wrapping a button wrapping a span: keep the outermost, except text boxes.
    const parent = e.parentElement && e.parentElement.closest(SEL)
    if (parent && kept.has(parent) && !editable) continue
    kept.add(e)
    const by = (e.getAttribute('aria-labelledby') || '').split(/\s+/).map((id) => id && document.getElementById(id)).filter(Boolean).map((x) => x.innerText).join(' ')
    const img = e.querySelector && e.querySelector('img[alt]')
    let name = clean(e.getAttribute('aria-label') || by || (e.labels && e.labels[0] && e.labels[0].innerText) || e.getAttribute('placeholder') || '')
    if (!name && !editable) name = clean(e.innerText || e.getAttribute('title') || (img && img.alt) || e.getAttribute('value') || '')
    if (!name) name = clean(e.getAttribute('title') || e.getAttribute('name') || '')
    const kind = role || (tag === 'a' ? 'link' : tag === 'select' ? 'select' : ['checkbox', 'radio'].includes(type) ? type : editable ? 'textbox' : 'button')
    const item = { id: out.length + 1, type: kind, name: name.slice(0, 100) }
    if (editable && tag !== 'select' && type !== 'password') {
      const v = clean(e.isContentEditable ? e.innerText : e.value)
      if (v) item.value = v.slice(0, 60)
    }
    if (type === 'password') item.password = true
    if (tag === 'select') item.value = clean(e.selectedOptions && e.selectedOptions[0] && e.selectedOptions[0].text).slice(0, 60)
    if (tag === 'textarea' || e.isContentEditable) item.multiline = true
    if (e.disabled || e.getAttribute('aria-disabled') === 'true') item.disabled = true
    if (e.checked || e.getAttribute('aria-checked') === 'true' || e.getAttribute('aria-selected') === 'true') item.checked = true
    if (r.bottom < 0 || r.top > innerHeight) item.offscreen = true
    e.setAttribute('data-orbi-id', String(item.id))
    out.push(item)
    if (out.length >= 800) break
  }
  const text = clean(document.body ? document.body.innerText : '')
  return {
    title: document.title,
    url: location.href,
    loading: document.readyState !== 'complete',
    scrolled: Math.round((scrollY / Math.max(1, document.documentElement.scrollHeight - innerHeight)) * 100),
    elements: out,
    text: text.slice(0, 12000)
  }
}

function pageLocate(id) {
  const deep = (root) => {
    const hit = root.querySelector(`[data-orbi-id="${id}"]`)
    if (hit) return hit
    for (const e of root.querySelectorAll('*')) if (e.shadowRoot) { const x = deep(e.shadowRoot); if (x) return x }
    return null
  }
  const e = deep(document)
  if (!e) return { gone: true }
  e.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' })
  const r = e.getBoundingClientRect()
  const x = r.left + r.width / 2
  const y = r.top + r.height / 2
  let top = document.elementFromPoint(x, y)
  while (top && top.shadowRoot) {
    const inner = top.shadowRoot.elementFromPoint(x, y)
    if (!inner || inner === top) break
    top = inner
  }
  const tag = e.tagName.toLowerCase()
  return { x, y, hit: !!top && (top === e || e.contains(top) || top.contains(e)), select: tag === 'select', editable: tag === 'input' || tag === 'textarea' || e.isContentEditable }
}

function pageDom(id, action, text, replace, enter) {
  const deep = (root) => {
    const hit = root.querySelector(`[data-orbi-id="${id}"]`)
    if (hit) return hit
    for (const e of root.querySelectorAll('*')) if (e.shadowRoot) { const x = deep(e.shadowRoot); if (x) return x }
    return null
  }
  const e = deep(document)
  if (!e) return { gone: true }
  if (action === 'click') {
    e.click()
    return { done: true }
  }
  if (action === 'focus') {
    e.focus()
    if (replace) {
      if (e.isContentEditable) {
        const s = getSelection()
        s.removeAllRanges()
        const range = document.createRange()
        range.selectNodeContents(e)
        s.addRange(range)
      } else if (typeof e.select === 'function') e.select()
    } else if (!e.isContentEditable && typeof e.setSelectionRange === 'function') {
      try { e.setSelectionRange(e.value.length, e.value.length) } catch {}
    }
    return { done: document.activeElement === e || e.contains(document.activeElement) }
  }
  if (action === 'select') {
    const want = String(text).toLowerCase()
    const opt = [...e.options].find((o) => o.text.trim().toLowerCase() === want) || [...e.options].find((o) => o.text.toLowerCase().includes(want))
    if (!opt) return { error: `No option like "${text}". Options: ${[...e.options].map((o) => o.text.trim()).slice(0, 15).join(', ')}` }
    e.value = opt.value
    e.dispatchEvent(new Event('input', { bubbles: true }))
    e.dispatchEvent(new Event('change', { bubbles: true }))
    return { done: true, chose: opt.text.trim() }
  }
  // action === 'type': the fallback when real input isn't possible.
  e.focus()
  if (e.isContentEditable) {
    if (replace) document.execCommand('selectAll')
    document.execCommand('insertText', false, text)
  } else {
    const proto = e instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype
    Object.getOwnPropertyDescriptor(proto, 'value').set.call(e, replace ? text : e.value + text) // React-safe
    e.dispatchEvent(new Event('input', { bubbles: true }))
    e.dispatchEvent(new Event('change', { bubbles: true }))
  }
  if (enter) {
    for (const t of ['keydown', 'keypress', 'keyup']) e.dispatchEvent(new KeyboardEvent(t, { key: 'Enter', code: 'Enter', keyCode: 13, which: 13, bubbles: true }))
    // ponytail: a site that already submitted on the keydown may see a second submit here.
    if (e.form && e.form.requestSubmit) e.form.requestSubmit()
  }
  return { done: true }
}

// ── What Dreamwalker can ask for ─────────────────────────────────────────────────────────────
const OPS = {
  async tabs() {
    const tabs = await chrome.tabs.query({})
    return { ok: true, tabs: tabs.slice(0, 80).map((t) => ({ tab: t.id, title: t.title, url: t.url, active: t.active, window: t.windowId })) }
  },
  async switch(m) {
    const t = await chrome.tabs.update(m.tab, { active: true })
    await chrome.windows.update(t.windowId, { focused: true })
    return { ok: true, tab: t.id, title: t.title, url: t.url }
  },
  async close(m) {
    const t = await chrome.tabs.get(m.tab)
    await chrome.tabs.remove(m.tab)
    return { ok: true, closed: t.title }
  },
  // m.mode: "current" = load it in the tab in front; "new" = always a new tab; "reuse" (default) = switch to a
  // tab that already shows that site/page, else a new tab. New tabs go into the window used last, never a new
  // window ("Open Overleaf" landed in a different Opera window than the one the user had open, 2026-12-21).
  async open(m) {
    const win = await chrome.windows.getLastFocused({ windowTypes: ['normal'] }).catch(() => null)
    const mode = m.mode || 'reuse'
    if (mode === 'reuse') {
      const want = new URL(m.url)
      const wantPath = want.pathname.replace(/\/$/, '') + want.search
      const tabs = await chrome.tabs.query({})
      const same = tabs.find((t) => {
        try {
          const u = new URL(t.url || t.pendingUrl || '')
          return u.host === want.host && (wantPath === '' || (u.pathname.replace(/\/$/, '') + u.search).startsWith(wantPath))
        } catch {
          return false
        }
      })
      if (same) {
        await chrome.tabs.update(same.id, { active: true })
        await chrome.windows.update(same.windowId, { focused: true })
        return { ok: true, reused: true, tab: same.id, title: same.title, url: same.url }
      }
    }
    let t = null
    if (mode === 'current') {
      const [active] = await chrome.tabs.query({ active: true, ...(win ? { windowId: win.id } : { lastFocusedWindow: true }) })
      if (active) t = await chrome.tabs.update(active.id, { url: m.url, active: true })
    }
    if (!t) t = await chrome.tabs.create({ url: m.url, active: true, ...(win ? { windowId: win.id } : {}) })
    await chrome.windows.update(t.windowId, { focused: true })
    t = await settle(t.id)
    return { ok: true, tab: t.id, title: t.title, url: t.url }
  },
  async read(m) {
    const t = await target(m)
    const page = await inPage(t.id, pageRead, [m.scroll || ''])
    if (!page) return { ok: false, error: "Couldn't read this page." }
    return { ok: true, tab: t.id, ...page }
  },
  async click(m) {
    const t = await target(m)
    return watchNewTabs(async () => {
      const at = await inPage(t.id, pageLocate, [m.el])
      if (!at || at.gone) return { ok: false, error: 'That element is not on the page any more: read the page again.' }
      let how = 'mouse'
      if (at.hit && !at.select) {
        try {
          await realClick(t.id, at.x, at.y)
        } catch {
          how = 'script'
        }
      } else how = 'script' // covered by something (a banner), or a dropdown: ask the element itself
      if (how === 'script') await inPage(t.id, pageDom, [m.el, 'click', '', false, false])
      const after = await settle(t.id)
      return { ok: true, how, title: after && after.title, url: after && after.url, ...(at.hit ? {} : { note: 'Something was covering it, so it was clicked directly.' }) }
    })
  },
  async type(m) {
    const t = await target(m)
    return watchNewTabs(async () => {
      const at = await inPage(t.id, pageLocate, [m.el])
      if (!at || at.gone) return { ok: false, error: 'That element is not on the page any more: read the page again.' }
      if (at.select) {
        const r = await inPage(t.id, pageDom, [m.el, 'select', m.text, true, false])
        return r.error ? { ok: false, error: r.error } : { ok: true, chose: r.chose }
      }
      let how = 'keyboard'
      try {
        const f = await inPage(t.id, pageDom, [m.el, 'focus', '', m.replace !== false, false])
        if (!f.done) throw new Error('no focus')
        await attach(t.id)
        if (m.text) await cdp(t.id, 'Input.insertText', { text: m.text })
        else if (m.replace !== false) await realKey(t.id, 'Backspace')
        if (m.enter) await realKey(t.id, 'Enter')
      } catch {
        how = 'script'
        await inPage(t.id, pageDom, [m.el, 'type', m.text || '', m.replace !== false, !!m.enter])
      }
      const after = m.enter ? await settle(t.id) : t
      return { ok: true, how, typed: (m.text || '').length, pressedEnter: !!m.enter, title: after && after.title, url: after && after.url }
    })
  }
}
