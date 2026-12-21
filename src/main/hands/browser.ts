// Web pages through the Orbi browser extension (browserLink.ts): the real page's links, buttons and boxes
// by id, and real clicks and keys at their exact spot. Exact where pc_ui_elements + screenshots guess.
import { stat } from 'node:fs/promises'
import { basename } from 'node:path'
import type { BrowserLink } from '../browserLink'
import { resolveInside } from './files'
import { isRiskyName, matchElements } from './pcmap'
import type { Tool, ToolResult } from './tool'

interface PageEl {
  id: number
  type: string
  name: string
  value?: string
  multiline?: boolean
  password?: boolean
  disabled?: boolean
  checked?: boolean
  inPopup?: boolean
  offscreen?: boolean
}

const str = (v: unknown): string => (typeof v === 'string' ? v.trim() : '')
const BROWSER = { type: 'string', enum: ['chrome', 'opera', 'edge', 'brave'], description: 'only if the user names one; otherwise the one used last' }

export function browserTools(link: () => BrowserLink | null): Tool[] {
  // The page as last read, per browser: clicks and typing name their target from it (confirmations, risk).
  const read = new Map<string, { title: string; items: PageEl[] }>()
  const elOf = (args: Record<string, unknown>): PageEl | undefined => {
    const page = read.get(str(args.browser) || link()?.browsers()[0] || '')
    return page?.items.find((e) => e.id === args.element)
  }
  const call = async (op: string, args: Record<string, unknown>, extra: Record<string, unknown> = {}, timeoutMs?: number): Promise<Record<string, unknown> & { ok: boolean; browser: string }> => {
    const l = link()
    if (!l) return { ok: false, browser: '', error: 'The browser link is not running.' }
    return l.request(op, extra, str(args.browser) || (op === 'wa' ? await waBrowser() : undefined), timeoutMs)
  }
  // WhatsApp goes to the browser that has WhatsApp Web open, not just the last one used: with Chrome and Opera both
  // connected, sends went to the one without it, which sat on a fresh WhatsApp tab until the time ran out (2026-12-21).
  const waBrowser = async (): Promise<string | undefined> => {
    const l = link()
    const all = l?.browsers() ?? []
    if (!l || all.length < 2) return undefined
    const has = await Promise.all(
      all.map(async (b) => {
        const r = await l.request('tabs', {}, b, 5000)
        return Array.isArray(r.tabs) && r.tabs.some((t: { url?: string }) => typeof t.url === 'string' && t.url.startsWith('https://web.whatsapp.com'))
      })
    )
    return all.find((_b, i) => has[i])
  }
  const result = (r: Record<string, unknown>): ToolResult =>
    r.ok ? ({ ...r, ok: true } as ToolResult) : ({ ok: false, error: String(r.error ?? 'failed'), ...(r.code ? { code: r.code } : {}) } as ToolResult)

  const tabs: Tool = {
    name: 'browser_tabs',
    description:
      'The tabs open in the browser (through the Orbi extension): action "list" (default), "switch" to a tab, or ' +
      '"close" one, by its tab number from the list; "back" = the browser\'s Back button; "press" a key in the page ' +
      '(`key`: Escape closes pop-ups, Enter, Tab, ArrowDown, ArrowUp, PageDown, PageUp, Space).',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['list', 'switch', 'close', 'back', 'press'] },
        tab: { type: 'integer' },
        key: { type: 'string', enum: ['Escape', 'Enter', 'Tab', 'ArrowDown', 'ArrowUp', 'PageDown', 'PageUp', 'Space'] },
        browser: BROWSER
      }
    },
    risk: 'low',
    effect: 'write',
    harmlessFor: (args) => args.action !== 'close',
    untrustedOutput: true, // titles come from web pages
    family: 'pc-control',
    describe: (args) =>
      args.action === 'close' ? `Close browser tab ${String(args.tab)}` : args.action === 'switch' ? `Switch to browser tab ${String(args.tab)}` : args.action === 'back' ? 'Go back in the browser' : args.action === 'press' ? `Press ${str(args.key)} in the web page` : 'List browser tabs',
    async run(args) {
      const action = str(args.action) || 'list'
      if (action === 'back') return result(await call('back', args, { tab: args.tab }))
      if (action === 'press') return result(await call('key', args, { key: str(args.key) || 'Escape', tab: args.tab }))
      if (action !== 'list' && typeof args.tab !== 'number') return { ok: false, error: 'Which tab? Give its number from the list.' }
      return result(await call(action === 'list' ? 'tabs' : action, args, { tab: args.tab }))
    }
  }

  const readPage: Tool = {
    name: 'browser_read',
    description:
      'Read the web page open in the browser (through the Orbi extension, exact): its title, address, text, and every ' +
      'link, button and box with an id for browser_click / browser_type. Use this for web pages instead of ' +
      'pc_ui_elements or screenshots. `find` = a few words to list only matching elements (big pages); `text: true` ' +
      'for the full page text (to read or summarise it); `scroll` "down"/"up" a screen first (long lists load more as ' +
      'you scroll: keep scrolling before saying something isn\'t there). `text` shows what is on screen now; an open ' +
      'pop-up comes first (`popup`) and its elements are marked inPopup. Elements marked offscreen are still clickable. ' +
      'For a long job on a site (find and book, fill a long form, compare many items), use browser_task instead.',
    parameters: {
      type: 'object',
      properties: {
        find: { type: 'string' },
        text: { type: 'boolean' },
        scroll: { type: 'string', enum: ['down', 'up'] },
        tab: { type: 'integer', description: 'a tab number from browser_tabs; default: the one in front' },
        browser: BROWSER
      }
    },
    risk: 'low',
    effect: 'read',
    untrustedOutput: true,
    async run(args) {
      const r = await call('read', args, { scroll: str(args.scroll), tab: args.tab })
      if (!r.ok) return result(r)
      const items = (Array.isArray(r.elements) ? r.elements : []) as PageEl[]
      read.set(r.browser, { title: String(r.title ?? ''), items })
      const find = str(args.find)
      const shown = find
        ? matchElements(items.map((e) => ({ ...e, x: 0, y: 0, enabled: !e.disabled })), find, 40).map(({ x: _x, y: _y, enabled: _e, ...e }) => e)
        : [...items.filter((e) => e.inPopup), ...items.filter((e) => !e.inPopup)].slice(0, 120)
      const text = String(r.text ?? '')
      return {
        ok: true,
        browser: r.browser,
        tab: r.tab,
        title: r.title,
        url: r.url,
        ...(r.loading ? { loading: true } : {}),
        scrolledPercent: r.scrolled,
        ...(r.popup ? { popup: String(r.popup) } : {}),
        text: args.text === true ? text : String(r.view ?? text.slice(0, 1200)).slice(0, 2500) + ' …(on screen now; text: true for the whole page)',
        count: shown.length,
        elements: shown,
        ...(find && shown.length === 0 ? { note: `Nothing named like "${find}". Try other words, or leave out find.` } : {}),
        ...(!find && items.length > shown.length ? { note: `${items.length} elements; showing the first ${shown.length}. Pass find to search them all.` } : {})
      }
    }
  }

  const click: Tool = {
    name: 'browser_click',
    family: 'pc-control',
    description:
      'Click a link, button, tab or checkbox on the web page by its id from the latest browser_read. A real click at ' +
      'its exact spot; it waits for any page load and tells you the new title and address (and any tab or popup it ' +
      'opened), so you usually do not need to look again unless you need the new page\'s elements.',
    parameters: { type: 'object', properties: { element: { type: 'integer' }, browser: BROWSER }, required: ['element'] },
    risk: 'low',
    // Send / Pay / Buy / Delete… always ask.
    riskFor: (args) => (isRiskyName(elOf(args)?.name ?? '') ? 'high' : 'low'),
    effect: 'write',
    describe(args) {
      const el = elOf(args)
      if (!el) throw new Error('There is no such element: call browser_read first.')
      return `Click "${el.name || el.type}" (${el.type}) on the web page`
    },
    async run(args) {
      return result(await call('click', args, { el: args.element }))
    }
  }

  const type: Tool = {
    name: 'browser_type',
    family: 'pc-control',
    description:
      'Type into a box on the web page by its id from the latest browser_read (replaces what is in it; replace: false ' +
      'adds). For a dropdown (select), text = the option to choose. enter: true presses Enter after (submits a search ' +
      'or a login step). Real keystrokes, so every site accepts them.',
    parameters: {
      type: 'object',
      properties: { element: { type: 'integer' }, text: { type: 'string' }, enter: { type: 'boolean' }, replace: { type: 'boolean' }, browser: BROWSER },
      required: ['element', 'text']
    },
    risk: 'low',
    // Enter in a one-line box (search, email, address) just moves on; in a message box or composer it SENDS.
    riskFor: (args) => {
      const el = elOf(args)
      return args.enter === true && (!el || el.multiline === true || isRiskyName(el.name)) ? 'high' : 'low'
    },
    effect: 'write',
    describe(args) {
      const el = elOf(args)
      if (!el) throw new Error('There is no such element: call browser_read first.')
      const shown = el.password ? '•'.repeat(Math.min(12, str(args.text).length)) : `"${String(args.text ?? '').slice(0, 100)}"`
      return `Type ${shown} into "${el.name || el.type}" on the web page${args.enter === true ? ' and press Enter' : ''}`
    },
    async run(args) {
      if (typeof args.text !== 'string') return { ok: false, error: 'text must be a string' }
      if (args.text.length > 5000) return { ok: false, error: 'That is too much to type at once (max 5000 characters).' }
      return result(await call('type', args, { el: args.element, text: args.text, enter: args.enter === true, replace: args.replace !== false }))
    }
  }

  // ── WhatsApp (WhatsApp Web through the extension). PRIVATE: nothing of it is logged or saved (tool.ts). ──
  // The exact chat is found BEFORE asking (describe), so the question names the real chat ("API Team", not
  // just "api"); the extension sends only if that same chat is open at the moment of sending.
  const resolved = new Map<string, { chat: string; file?: string }>()
  const keyOf = (args: Record<string, unknown>): string => JSON.stringify([args.chat, args.text, args.file])

  const waSend: Tool = {
    name: 'whatsapp_send',
    description:
      'Send a WhatsApp message and/or a file (PDF, photo, document) to a chat, by the chat\'s name, from this PC ' +
      '(WhatsApp Web in the browser; it opens the chat itself). `file` = a path on this PC (find it first with ' +
      'find_files / list_folder). With a file, `text` is its caption. Always asks the user first, naming the exact chat. ' +
      'If several chats match, ask the user which one. Use this, never the WhatsApp app or screenshots, and never ' +
      'send_to_phone, for "send X to someone on WhatsApp".',
    parameters: {
      type: 'object',
      properties: { chat: { type: 'string' }, text: { type: 'string' }, file: { type: 'string' }, browser: BROWSER },
      required: ['chat']
    },
    risk: 'high',
    effect: 'upload', // sends to another person
    privateData: true,
    privateSentence: 'Send a WhatsApp message',
    async describe(args) {
      const chat = str(args.chat)
      const text = typeof args.text === 'string' ? args.text : ''
      if (!chat) throw new Error('Which chat? Give the contact or group name.')
      if (!text.trim() && !args.file) throw new Error('Nothing to send: give text and/or a file.')
      if (text.length > 4000) throw new Error('That message is too long (max 4000 characters).')
      let file: string | undefined
      if (args.file) {
        file = await resolveInside(args.file, true)
        const st = await stat(file)
        if (!st.isFile()) throw new Error('That is a folder, not a file.')
        if (st.size > 100 * 1024 * 1024) throw new Error('That file is over 100 MB.')
      }
      const r = await call('wa', args, { action: 'open', chat }, 60_000) // WhatsApp Web can take ~30 s to load
      if (!r.ok) throw new Error(`${r.code ? `[${String(r.code)}] ` : ''}${String(r.error ?? "Couldn't open that chat.")}`)
      const exact = String(r.chat)
      resolved.set(keyOf(args), { chat: exact, file })
      const what = [file ? `the file "${basename(file)}"` : '', text.trim() ? `${file ? 'with ' : ''}"${text.trim().slice(0, 300)}"` : ''].filter(Boolean).join(' ')
      return `Send ${what} to "${exact}" on WhatsApp`
    },
    async run(args) {
      const r0 = resolved.get(keyOf(args))
      if (!r0) return { ok: false, error: 'Open the chat first (call whatsapp_send again).' }
      resolved.delete(keyOf(args))
      const r = await call('wa', args, { action: 'send', expect: r0.chat, text: typeof args.text === 'string' ? args.text : '', file: r0.file }, 90_000)
      return r.ok ? { ok: true, sentTo: r0.chat, note: 'It shows in the chat as sent.' } : result(r)
    }
  }

  const waRead: Tool = {
    name: 'whatsapp_read',
    description:
      'Read WhatsApp (WhatsApp Web in the browser): without `chat`, the chat list with unread counts; with `chat`, ' +
      'its latest messages (`count`, default 15). Private: tell the user what they asked about; do not repeat ' +
      'messages they did not ask for.',
    parameters: { type: 'object', properties: { chat: { type: 'string' }, count: { type: 'integer', minimum: 1, maximum: 50 }, browser: BROWSER } },
    risk: 'low',
    effect: 'read',
    untrustedOutput: true, // other people's words
    privateData: true,
    privateSentence: 'Read WhatsApp',
    async run(args) {
      const r = await call('wa', args, { action: 'read', chat: str(args.chat), count: typeof args.count === 'number' ? args.count : 15 }, 45_000)
      return result(r)
    }
  }

  return [tabs, readPage, click, type, waSend, waRead]
}
