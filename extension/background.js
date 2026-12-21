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
  const k = { Enter: [13, '\r'], Backspace: [8, ''], Escape: [27, ''], Tab: [9, ''], ArrowDown: [40, ''], ArrowUp: [38, ''], PageDown: [34, ''], PageUp: [33, ''], Space: [32, ' '] }[key]
  if (!k) throw new Error('unknown key ' + key)
  await attach(tabId)
  const base = { key, code: key, windowsVirtualKeyCode: k[0], nativeVirtualKeyCode: k[0] }
  await cdp(tabId, 'Input.dispatchKeyEvent', { type: k[1] ? 'keyDown' : 'rawKeyDown', text: k[1] || undefined, ...base })
  await cdp(tabId, 'Input.dispatchKeyEvent', { type: 'keyUp', ...base })
}

// ── Functions that run INSIDE the page (self-contained: no outside variables) ──────────────────
function pageRead(scroll) {
  // Scroll the page; if it can't move (lists that scroll inside a box, like redBus's), the biggest scrollable box.
  if (scroll === 'down' || scroll === 'up') {
    const dy = (scroll === 'down' ? 1 : -1) * innerHeight * 0.85
    const y0 = scrollY
    window.scrollBy(0, dy)
    if (scrollY === y0) {
      let best = null
      let area = 0
      for (const e of document.querySelectorAll('*')) {
        if (e.scrollHeight <= e.clientHeight + 20) continue
        const o = getComputedStyle(e).overflowY
        if (o !== 'auto' && o !== 'scroll') continue
        const r = e.getBoundingClientRect()
        const a = Math.max(0, Math.min(r.bottom, innerHeight) - Math.max(r.top, 0)) * r.width
        if (a > area) { area = a; best = e }
      }
      if (best) best.scrollBy(0, dy * Math.min(1, best.clientHeight / innerHeight))
    }
  }
  // An open pop-up (a dialog, a seat map, a boarding-point picker) is what the user is looking at.
  const shown = (e) => { const r = e.getBoundingClientRect(); return r.width > 40 && r.height > 40 && getComputedStyle(e).visibility !== 'hidden' && getComputedStyle(e).display !== 'none' }
  const dialogs = [...document.querySelectorAll('dialog[open],[role=dialog],[role=alertdialog],[aria-modal=true]')].filter(shown)
  const dialog = dialogs[dialogs.length - 1] || null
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
  // Things that only LOOK clickable (a hand cursor): suggestion lists, cards and chips built from plain boxes.
  // redBus's city suggestions were invisible like this, so the agent couldn't pick "Agra" (2026-12-21).
  const inFound = new Set(found)
  for (const e of document.querySelectorAll('div,span,li,p,img,label,td,h3,h4')) {
    if (found.length > 1500) break
    if (inFound.has(e) || e.closest(SEL)) continue
    const st = getComputedStyle(e)
    if (st.cursor !== 'pointer') continue
    if (e.parentElement && getComputedStyle(e.parentElement).cursor === 'pointer') continue // the outermost one
    const t = (e.innerText || e.getAttribute('alt') || '').trim()
    if (!t || t.length > 200) continue
    found.push(e)
  }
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
    if (dialog && dialog.contains(e)) item.inPopup = true
    e.setAttribute('data-orbi-id', String(item.id))
    out.push(item)
    if (out.length >= 800) break
  }
  const text = clean(document.body ? document.body.innerText : '')
  // What is on screen now: the text of the visible part of the page (reading from the top missed everything
  // below the first screen and inside pop-ups, 2026-12-21).
  const seen = []
  const tw = document.createTreeWalker(document.body || document.documentElement, NodeFilter.SHOW_TEXT)
  let len = 0
  for (let n = tw.nextNode(); n && len < 5000; n = tw.nextNode()) {
    const t = clean(n.textContent)
    if (!t || !n.parentElement) continue
    const r = n.parentElement.getBoundingClientRect()
    if (r.bottom < 0 || r.top > innerHeight || r.width === 0) continue
    if (getComputedStyle(n.parentElement).visibility === 'hidden') continue
    seen.push(t)
    len += t.length + 1
  }
  return {
    title: document.title,
    url: location.href,
    loading: document.readyState !== 'complete',
    scrolled: Math.round((scrollY / Math.max(1, document.documentElement.scrollHeight - innerHeight)) * 100),
    elements: out,
    text: text.slice(0, 12000),
    view: seen.join(' ').slice(0, 5000),
    ...(dialog ? { popup: clean(dialog.innerText).slice(0, 4000) } : {})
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

// ── WhatsApp Web ──────────────────────────────────────────────────────────────────────────────
// The desktop app shows Windows nothing (every element search came back empty, 2026-12-20); web.whatsapp.com
// is a real page. Its markup changes now and then, so everything is found by ARIA labels/roles and titles,
// with a couple of fallbacks, and every step is checked (the chat header, the sent bubble).
function pageWa(action, arg) {
  const q = (sel, root) => (root || document).querySelector(sel)
  const qa = (sel, root) => [...(root || document).querySelectorAll(sel)]
  const clean = (s) => String(s || '').replace(/\s+/g, ' ').trim()
  const center = (e) => {
    e.scrollIntoView({ block: 'center', behavior: 'instant' })
    const r = e.getBoundingClientRect()
    return { x: r.left + r.width / 2, y: r.top + r.height / 2 }
  }
  const side = q('#pane-side') || q('[aria-label="Chat list"]') || q('[aria-label*="Chat list" i]')
  const search = () =>
    q('#side [contenteditable="true"]') || q('[contenteditable="true"][aria-label*="Search" i]') || q('input[aria-label*="Search" i]') || q('[role="textbox"][aria-label*="Search" i]')
  const main = q('#main')
  const header = () => (main ? clean((q('header span[title]', main) || {}).title || (q('header', main) || {}).innerText || '') : '')
  const composer = () => main && (q('footer [contenteditable="true"]', main) || q('[contenteditable="true"][aria-label*="message" i]', main))
  const focusAll = (e) => {
    e.focus()
    if (e.isContentEditable) {
      const s = getSelection()
      s.removeAllRanges()
      const range = document.createRange()
      range.selectNodeContents(e)
      s.addRange(range)
    } else if (e.select) e.select()
  }
  const rows = () => (side ? qa('[role="listitem"], [role="row"], [role="gridcell"]', side) : [])
  const titleOf = (row) => clean((q('span[title]', row) || {}).title || '')
  const outgoing = () => (main ? qa('.message-out', main) : [])

  if (action === 'state') {
    const qr = !!(q('canvas[aria-label*="Scan" i]') || q('[data-ref] canvas') || q('div[data-ref]'))
    return { loggedIn: !!(side || search()), qr }
  }
  if (action === 'search') {
    const box = search()
    if (!box) return { error: 'no search box' }
    focusAll(box)
    return { ok: true }
  }
  if (action === 'results') {
    // Rows of the search results with their chat title; exact name first, then starts-with, then contains.
    const want = clean(arg).toLowerCase()
    const seen = new Set()
    const found = []
    for (const row of rows()) {
      const t = titleOf(row)
      if (!t || seen.has(t)) continue
      seen.add(t)
      const l = t.toLowerCase()
      const rank = l === want ? 3 : l.startsWith(want) ? 2 : l.includes(want) ? 1 : 0
      if (rank) found.push({ title: t, rank, row })
    }
    found.sort((a, b) => b.rank - a.rank)
    const exact = found.filter((f) => f.rank === 3)
    const pick = exact.length === 1 ? exact[0] : found.length === 1 ? found[0] : null
    return { titles: found.slice(0, 8).map((f) => f.title), pick: pick ? { title: pick.title, ...center(pick.row) } : null }
  }
  if (action === 'header') {
    // The name may sit in a span with a title, or only in the header's text (with "online", "typing…" etc.).
    const names = main ? [...qa('header span[title]', main).map((e) => clean(e.title)), ...qa('header span[dir="auto"]', main).map((e) => clean(e.innerText))] : []
    const want = clean(arg).toLowerCase()
    const whole = main ? clean((q('header', main) || {}).innerText || '').toLowerCase() : ''
    return { title: names.find(Boolean) || header(), matches: !!want && (names.some((n) => n.toLowerCase() === want) || whole.includes(want)) }
  }
  if (action === 'composer') {
    const box = composer()
    if (!box) return { error: 'no message box' }
    focusAll(box)
    return { ok: true, count: outgoing().length }
  }
  if (action === 'lastOut') {
    const all = outgoing()
    const last = all[all.length - 1]
    return { count: all.length, text: last ? clean(last.innerText).slice(0, 300) : '' }
  }
  if (action === 'attach') {
    const btn = main && (q('footer [aria-label="Attach"]', main) || q('footer [title="Attach"]', main) || q('footer span[data-icon*="plus"]', main) || q('footer span[data-icon*="attach"]', main))
    if (!btn) return { error: 'no attach button' }
    return center(btn.closest('button, [role="button"]') || btn)
  }
  if (action === 'fileInput') {
    // The document input takes any file; the photos one only images/videos.
    const inputs = qa('input[type="file"]')
    const media = /\.(jpe?g|png|gif|webp|mp4|3gp|mov)$/i.test(arg)
    const i = inputs.findIndex((x) => (media ? /image|video/.test(x.accept) : !x.accept || x.accept === '*' || !/^(image|video)/.test(x.accept)))
    return { index: i, count: inputs.length }
  }
  if (action === 'caption') {
    const box = q('[contenteditable="true"][aria-label*="caption" i]') || q('[role="textbox"][aria-label*="caption" i]')
    if (!box) return { error: 'no caption box' }
    focusAll(box)
    return { ok: true }
  }
  if (action === 'sendButton') {
    const btn = q('[aria-label="Send"][role="button"]') || q('div[role="button"][aria-label*="Send" i]') || q('span[data-icon="send"]') || q('span[data-icon*="send"]')
    return btn ? center(btn.closest('[role="button"], button') || btn) : { error: 'no send button' }
  }
  if (action === 'messages') {
    const items = main ? qa('[data-pre-plain-text]', main) : []
    return {
      chat: header(),
      messages: items.slice(-Math.max(1, Math.min(50, arg || 15))).map((m) => {
        const meta = m.getAttribute('data-pre-plain-text') || '' // "[10:32, 21/12/2026] Name: "
        const mm = /^\[([^\]]+)\]\s*(.*?):\s*$/.exec(meta)
        return { time: mm ? mm[1] : '', from: mm ? mm[2] : '', text: clean(m.innerText).slice(0, 600) }
      })
    }
  }
  if (action === 'chats') {
    return {
      chats: rows()
        .map((row) => {
          const title = titleOf(row)
          const badge = q('[aria-label*="unread" i]', row)
          return title && { chat: title, unread: badge ? parseInt(badge.getAttribute('aria-label'), 10) || 1 : 0, last: clean(row.innerText).replace(title, '').slice(0, 120) }
        })
        .filter(Boolean)
        .slice(0, 30)
    }
  }
  return { error: 'unknown' }
}

async function waTab() {
  const [t] = await chrome.tabs.query({ url: 'https://web.whatsapp.com/*' })
  let tab = t
  if (!tab) {
    const win = await chrome.windows.getLastFocused({ windowTypes: ['normal'] }).catch(() => null)
    tab = await chrome.tabs.create({ url: 'https://web.whatsapp.com/', active: true, ...(win ? { windowId: win.id } : {}) })
  } else {
    await chrome.tabs.update(tab.id, { active: true })
  }
  await chrome.windows.update(tab.windowId, { focused: true })
  // WhatsApp Web takes a while to load its chats.
  for (let i = 0; i < 60; i++) {
    const s = await inPage(tab.id, pageWa, ['state']).catch(() => null)
    if (s && s.loggedIn) return tab
    if (s && s.qr && i > 6) throw new Error('[not-logged-in] ' + 'WhatsApp Web is not logged in: the user has to scan the QR code in the browser once (WhatsApp on the phone → Linked devices).')
    await sleep(500)
  }
  throw new Error("[not-loaded] WhatsApp Web didn't finish loading.")
}

async function waOpenChat(tab, chat) {
  const now = await inPage(tab.id, pageWa, ['header', chat])
  if (now.matches) return { title: chat }
  const s = await inPage(tab.id, pageWa, ['search'])
  if (s.error) return { error: "Couldn't find WhatsApp's search box.", code: 'no-search-box' }
  await attach(tab.id)
  await cdp(tab.id, 'Input.insertText', { text: chat })
  let r = null
  for (let i = 0; i < 10; i++) {
    await sleep(400)
    r = await inPage(tab.id, pageWa, ['results', chat])
    if (r.pick) break
  }
  if (!r || !r.pick) {
    return r && r.titles.length
      ? { error: `Several chats match "${chat}": ${r.titles.join(', ')}. Ask the user which one.`, choices: r.titles, code: 'several-match' }
      : { error: `No WhatsApp chat matches "${chat}".`, code: 'no-match' }
  }
  await realClick(tab.id, r.pick.x, r.pick.y)
  for (let i = 0; i < 10; i++) {
    await sleep(300)
    const h = await inPage(tab.id, pageWa, ['header', r.pick.title])
    if (h.matches) return { title: r.pick.title }
  }
  return { error: `Clicked "${r.pick.title}" but that chat didn't open.`, code: 'chat-not-opened' }
}

const WA = {
  async open(m) {
    const tab = await waTab()
    const c = await waOpenChat(tab, m.chat)
    return c.error ? { ok: false, error: c.error, choices: c.choices, code: c.code } : { ok: true, chat: c.title }
  },
  async read(m) {
    const tab = await waTab()
    if (!m.chat) return { ok: true, ...(await inPage(tab.id, pageWa, ['chats'])) }
    const c = await waOpenChat(tab, m.chat)
    if (c.error) return { ok: false, error: c.error, choices: c.choices, code: c.code }
    await sleep(600)
    return { ok: true, ...(await inPage(tab.id, pageWa, ['messages', m.count || 15])) }
  },
  async send(m) {
    const tab = await waTab()
    // The chat must be exactly the one the user approved; never send anywhere else.
    const h = await inPage(tab.id, pageWa, ['header', m.expect])
    if (!h.matches) {
      const c = await waOpenChat(tab, m.expect)
      if (c.error) return { ok: false, error: `The open chat is not "${m.expect}", so nothing was sent.`, code: 'wrong-chat' }
    }
    const before = await inPage(tab.id, pageWa, ['lastOut'])
    await attach(tab.id)
    if (m.file) {
      const a = await inPage(tab.id, pageWa, ['attach'])
      if (a.error) return { ok: false, error: "Couldn't find WhatsApp's attach button.", code: 'no-attach' }
      await realClick(tab.id, a.x, a.y)
      await sleep(700)
      const fi = await inPage(tab.id, pageWa, ['fileInput', m.file])
      if (fi.index < 0) return { ok: false, error: "Couldn't find WhatsApp's file picker.", code: 'no-file-input' }
      const ev = await cdp(tab.id, 'Runtime.evaluate', { expression: `document.querySelectorAll('input[type="file"]')[${Number(fi.index)}]` })
      await cdp(tab.id, 'DOM.setFileInputFiles', { files: [m.file], objectId: ev.result.objectId })
      let btn = null
      for (let i = 0; i < 25; i++) {
        await sleep(400)
        btn = await inPage(tab.id, pageWa, ['sendButton'])
        if (!btn.error) break
      }
      if (!btn || btn.error) return { ok: false, error: "The file didn't open in WhatsApp's send preview.", code: 'no-preview' }
      if (m.text) {
        const cap = await inPage(tab.id, pageWa, ['caption'])
        if (!cap.error) await cdp(tab.id, 'Input.insertText', { text: m.text })
      }
      await realClick(tab.id, btn.x, btn.y)
    } else {
      const c = await inPage(tab.id, pageWa, ['composer'])
      if (c.error) return { ok: false, error: "Couldn't find the message box.", code: 'no-composer' }
      // Lines become Shift+Enter in WhatsApp; insertText keeps them as line breaks in the box.
      await cdp(tab.id, 'Input.insertText', { text: m.text })
      await realKey(tab.id, 'Enter')
    }
    // Check it really appeared as a sent message.
    for (let i = 0; i < 30; i++) {
      await sleep(500)
      const after = await inPage(tab.id, pageWa, ['lastOut'])
      if (after.count > before.count) return { ok: true, chat: m.expect, sent: true, shows: after.text }
    }
    return { ok: false, error: `Pressed send, but no new message showed up in "${m.expect}" within 15 s. Check WhatsApp before trying again (it may still be uploading).`, code: 'not-confirmed' }
  }
}

// ── What Dreamwalker can ask for ─────────────────────────────────────────────────────────────
const OPS = {
  async wa(m) {
    const f = WA[m.action]
    return f ? f(m) : { ok: false, error: 'unknown WhatsApp action' }
  },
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
  async back(m) {
    const t = await target(m)
    await chrome.tabs.goBack(t.id).catch(() => undefined)
    const after = await settle(t.id)
    return { ok: true, title: after && after.title, url: after && after.url }
  },
  async key(m) {
    const t = await target(m)
    await realKey(t.id, m.key)
    const after = await settle(t.id)
    return { ok: true, pressed: m.key, title: after && after.title, url: after && after.url }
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
