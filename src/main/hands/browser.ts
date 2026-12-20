// Web pages through the Orbi browser extension (browserLink.ts): the real page's links, buttons and boxes
// by id, and real clicks and keys at their exact spot. Exact where pc_ui_elements + screenshots guess.
import type { BrowserLink } from '../browserLink'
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
  const call = async (op: string, args: Record<string, unknown>, extra: Record<string, unknown> = {}): Promise<Record<string, unknown> & { ok: boolean; browser: string }> => {
    const l = link()
    if (!l) return { ok: false, browser: '', error: 'The browser link is not running.' }
    return l.request(op, extra, str(args.browser) || undefined)
  }
  const result = (r: Record<string, unknown>): ToolResult => (r.ok ? ({ ...r, ok: true } as ToolResult) : { ok: false, error: String(r.error ?? 'failed') })

  const tabs: Tool = {
    name: 'browser_tabs',
    description:
      'The tabs open in the browser (through the Orbi extension): action "list" (default), "switch" to a tab, or ' +
      '"close" one, by its tab number from the list.',
    parameters: {
      type: 'object',
      properties: { action: { type: 'string', enum: ['list', 'switch', 'close'] }, tab: { type: 'integer' }, browser: BROWSER }
    },
    risk: 'low',
    effect: 'write',
    harmlessFor: (args) => args.action !== 'close',
    untrustedOutput: true, // titles come from web pages
    family: 'pc-control',
    describe: (args) => (args.action === 'close' ? `Close browser tab ${String(args.tab)}` : args.action === 'switch' ? `Switch to browser tab ${String(args.tab)}` : 'List browser tabs'),
    async run(args) {
      const action = str(args.action) || 'list'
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
      'for the full page text (to read or summarise it); `scroll` "down"/"up" a screen first (for feeds that load more). ' +
      'Elements marked offscreen are still clickable.',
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
        : items.slice(0, 120)
      const text = String(r.text ?? '')
      return {
        ok: true,
        browser: r.browser,
        tab: r.tab,
        title: r.title,
        url: r.url,
        ...(r.loading ? { loading: true } : {}),
        scrolledPercent: r.scrolled,
        text: args.text === true ? text : text.slice(0, 1200) + (text.length > 1200 ? ' …(text: true for all of it)' : ''),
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

  return [tabs, readPage, click, type]
}
