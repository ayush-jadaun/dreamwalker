// The link to the Orbi browser extension (extension/ in the repo): one WebSocket per browser that has it.
// Listens on 127.0.0.1 only, and accepts only our extension: its id is pinned by the manifest's "key", and
// the browser sets the Origin header itself (a web page can't claim chrome-extension://<our id>).
import { randomUUID } from 'node:crypto'
import { WebSocketServer, type WebSocket } from 'ws'

export const EXTENSION_ID = 'inaappbdfhpkfpjgedglnpidlbcggjom'
export const BROWSER_LINK_PORT = 47613

interface Conn {
  ws: WebSocket
  browser: string // chrome, opera, edge, brave
  focusedAt: number
}

export class BrowserLink {
  private conns = new Set<Conn>()
  private waiting = new Map<string, (r: Record<string, unknown>) => void>()
  private server: WebSocketServer | null = null
  onChange: () => void = () => {}

  start(port = BROWSER_LINK_PORT): void {
    const server = new WebSocketServer({
      host: '127.0.0.1',
      port,
      maxPayload: 4 * 1024 * 1024,
      verifyClient: ({ origin }: { origin: string }) => origin === `chrome-extension://${EXTENSION_ID}`
    })
    server.on('error', (err) => console.error(`[browser] ${err.message}`)) // port taken: no extension link, nothing else breaks
    server.on('connection', (ws) => {
      const conn: Conn = { ws, browser: '?', focusedAt: 0 }
      ws.on('message', (data) => {
        let m: Record<string, unknown>
        try {
          m = JSON.parse(String(data))
        } catch {
          return
        }
        if (m.type === 'hello') {
          conn.browser = typeof m.browser === 'string' ? m.browser : 'chrome'
          conn.focusedAt = Number(m.focusedAt) || Date.now()
          this.conns.add(conn)
          console.log(`[browser] ${conn.browser} connected`)
          this.onChange()
        } else if (m.type === 'focus') conn.focusedAt = Number(m.focusedAt) || Date.now()
        else if (m.type === 'reply' && typeof m.id === 'string') this.waiting.get(m.id)?.(m)
      })
      ws.on('close', () => {
        if (this.conns.delete(conn)) {
          console.log(`[browser] ${conn.browser} disconnected`)
          this.onChange()
        }
      })
    })
    this.server = server
  }

  stop(): void {
    this.server?.close()
  }

  // Browsers with the extension, most recently used first.
  browsers(): string[] {
    return [...this.conns].sort((a, b) => b.focusedAt - a.focusedAt).map((c) => c.browser)
  }

  has(browser?: string): boolean {
    return this.pick(browser) !== null
  }

  private pick(browser?: string): Conn | null {
    const all = [...this.conns].sort((a, b) => b.focusedAt - a.focusedAt)
    if (browser && browser !== 'default') return all.find((c) => c.browser === browser) ?? null
    return all[0] ?? null
  }

  async request(op: string, args: Record<string, unknown>, browser?: string, timeoutMs = 25_000): Promise<Record<string, unknown> & { ok: boolean; browser: string }> {
    const conn = this.pick(browser)
    if (!conn) {
      const have = this.browsers()
      return {
        ok: false,
        browser: browser ?? '',
        error: have.length
          ? `The Orbi extension isn't in ${browser}; it is in ${have.join(', ')}.`
          : "The Orbi browser extension isn't connected (see Settings → Browser). Use pc_ui_elements instead."
      }
    }
    const id = randomUUID()
    const reply = new Promise<Record<string, unknown>>((resolve) => {
      this.waiting.set(id, resolve)
      setTimeout(() => resolve({ ok: false, error: 'The browser took too long to answer.', code: 'timeout' }), timeoutMs)
    })
    conn.ws.send(JSON.stringify({ id, op, ...args }))
    const r = await reply
    this.waiting.delete(id)
    const { type: _type, id: _id, ...rest } = r
    return { ...rest, ok: r.ok === true, browser: conn.browser }
  }
}
