// TERMINALS: a real terminal window that you can see and Orbi can use.
//
// Two kinds of tab:
//   shell   a real PowerShell (ConPTY via node-pty). You type in it; Orbi types into it too (terminal_run,
//           confirmed like run_command) and reads back exactly what's on it, from a headless copy of the
//           screen (no screenshots, no guessing from pixels).
//   claude  a live log of a Claude Code job (hands/claude.ts): every message, tool call and permission ask,
//           so you can watch what Claude is doing instead of it running invisibly.
//
// Only this window's webContents may type into a shell (checked per message, like the confirm window).

import { BrowserWindow, ipcMain, screen } from 'electron'
import { join } from 'node:path'
import { Terminal } from '@xterm/headless'
import type { IPty } from 'node-pty'
import { IPC, type ConsoleTab } from '../shared/ipc'

const MAX_REPLAY = 512 * 1024 // raw output kept per tab, replayed when the window (re)opens
const MAX_TABS = 12

interface Session extends ConsoleTab {
  pty?: IPty
  screen: Terminal // what's on the terminal right now, for Orbi to read
  raw: string
  lastData: number
}

export class Terminals {
  private sessions = new Map<number, Session>()
  private claudeTabs = new Map<string, number>() // project folder (lower-case) → tab id
  private nextId = 1
  private win: BrowserWindow | null = null
  private ready = false
  private shown: number | null = null // the tab on screen in the window

  constructor(private background: () => string) {
    const fromWin = (e: Electron.IpcMainEvent): boolean => !!this.win && !this.win.isDestroyed() && e.sender.id === this.win.webContents.id
    ipcMain.on(IPC.consoleReady, (e) => {
      if (!fromWin(e)) return
      this.ready = true
      this.sendTabs()
      for (const s of this.sessions.values()) if (s.raw) this.win!.webContents.send(IPC.consoleData, s.id, s.raw)
    })
    ipcMain.on(IPC.consoleInput, (e, id: unknown, data: unknown) => {
      if (!fromWin(e) || typeof data !== 'string') return
      const s = this.sessions.get(Number(id))
      if (s?.pty && s.alive) s.pty.write(data)
    })
    ipcMain.on(IPC.consoleResize, (e, id: unknown, cols: unknown, rows: unknown) => {
      if (!fromWin(e)) return
      const s = this.sessions.get(Number(id))
      const c = Math.max(20, Math.min(400, Math.floor(Number(cols)))), r = Math.max(5, Math.min(200, Math.floor(Number(rows))))
      if (!s || !Number.isFinite(c) || !Number.isFinite(r)) return
      s.screen.resize(c, r)
      if (s.pty && s.alive) s.pty.resize(c, r)
    })
    ipcMain.on(IPC.consoleSelected, (e, id: unknown) => {
      if (fromWin(e) && this.sessions.has(Number(id))) this.shown = Number(id)
    })
    ipcMain.on(IPC.consoleClose, (e, id: unknown) => {
      if (fromWin(e)) this.close(Number(id))
    })
  }

  /** A new PowerShell (macOS: the login shell) in `cwd`, shown in the window. */
  async openShell(cwd: string): Promise<ConsoleTab> {
    this.trim()
    const { spawn } = await import('node-pty')
    const env = { ...process.env } as Record<string, string>
    for (const k of Object.keys(env)) if (/^(AZURE_OPENAI_API_KEY|ELECTRON_)/.test(k)) delete env[k] // our secrets aren't the shell's
    // macOS: the user's own shell (zsh by default), as a login shell so their PATH and prompt are there.
    const mac = process.platform === 'darwin'
    const shell = mac ? process.env.SHELL || '/bin/zsh' : 'powershell.exe'
    const s = this.add('shell', `${mac ? (shell.split('/').pop() ?? 'zsh') : 'PowerShell'} · ${cwd.split(/[\\/]/).filter(Boolean).pop() ?? cwd}`, cwd)
    s.pty = mac
      ? spawn(shell, ['-l'], { name: 'xterm-256color', cols: s.screen.cols, rows: s.screen.rows, cwd, env })
      : spawn('powershell.exe', ['-NoLogo'], { name: 'xterm-256color', cols: s.screen.cols, rows: s.screen.rows, cwd, env, useConpty: true })
    s.pty.onData((d) => this.output(s, d))
    s.pty.onExit(() => {
      s.alive = false
      this.output(s, '\r\n\x1b[90m[the shell has exited]\x1b[0m\r\n')
      this.sendTabs()
    })
    this.show(true, s.id)
    return this.tab(s)
  }

  /** The Claude log tab for a project (made on first use). Returns a writer. */
  claudeLog(dir: string): (text: string) => void {
    let s = this.sessions.get(this.claudeTabs.get(dir.toLowerCase()) ?? -1)
    if (!s) {
      this.trim()
      s = this.add('claude', `Claude · ${dir.split(/[\\/]/).filter(Boolean).pop() ?? dir}`, dir)
      this.claudeTabs.set(dir.toLowerCase(), s.id)
    }
    const tab = s
    this.show(false, tab.id)
    return (text) => this.output(tab, text.replace(/\r?\n/g, '\r\n'))
  }

  /** Type `command` + Enter into a shell, wait until its output goes quiet, return what it printed. */
  async run(id: number | undefined, command: string, opts: { interrupt?: boolean; waitSeconds?: number } = {}): Promise<{ output: string; stillRunning: boolean; tab: number }> {
    const s = this.shell(id)
    await this.flush(s)
    const from = s.screen.buffer.active.baseY + s.screen.buffer.active.cursorY
    if (opts.interrupt) s.pty!.write('\x03')
    if (command) s.pty!.write(command.replace(/\r?\n/g, '\r') + '\r')
    const started = Date.now()
    const max = Math.max(1, Math.min(120, opts.waitSeconds ?? 15)) * 1000
    s.lastData = Date.now()
    while (Date.now() - started < max && (Date.now() - s.lastData < 1200 || Date.now() - started < 400)) await new Promise((r) => setTimeout(r, 150))
    await this.flush(s)
    return { output: this.lines(s, from), stillRunning: Date.now() - s.lastData < 1200, tab: s.id }
  }

  /** What's on a tab now (its last `lines` lines). */
  async read(id: number | undefined, lines = 60): Promise<{ output: string; tab: number; title: string; alive: boolean }> {
    const s = id === undefined ? this.latest() : this.sessions.get(id)
    if (!s) throw new Error(id === undefined ? 'No terminal is open. Open one with open_terminal.' : `There is no terminal tab ${id}.`)
    await this.flush(s)
    const b = s.screen.buffer.active
    return { output: this.lines(s, Math.max(0, b.baseY + b.cursorY + 1 - Math.min(500, lines))), tab: s.id, title: s.title, alive: s.alive }
  }

  list(): ConsoleTab[] {
    return [...this.sessions.values()].map((s) => this.tab(s))
  }

  /** Show the window. `focus` = bring it to the front (a shell you'll type in); else just show it. */
  show(focus: boolean, tabId?: number): void {
    const win = this.window()
    const reveal = (): void => {
      if (win.isDestroyed()) return
      if (tabId !== undefined) win.webContents.send(IPC.consoleSelect, tabId)
      if (focus) {
        win.show()
        win.focus()
      } else if (!win.isVisible()) win.showInactive()
    }
    if (this.ready) reveal()
    else win.webContents.once('did-finish-load', () => setTimeout(reveal, 50))
  }

  /** A picture of the Terminal window showing one tab (default: the newest), e.g. for the phone. */
  async snapshot(tabId?: number): Promise<Buffer> {
    const s = tabId === undefined ? this.latest() : this.sessions.get(tabId)
    if (!s) throw new Error(tabId === undefined ? 'No terminal is open.' : `There is no terminal tab ${tabId}.`)
    const win = this.window()
    if (!this.ready) await new Promise<void>((r) => win.webContents.once('did-finish-load', () => setTimeout(r, 300)))
    if (win.isMinimized()) win.restore()
    if (!win.isVisible()) win.showInactive()
    win.webContents.send(IPC.consoleSelect, s.id)
    await new Promise((r) => setTimeout(r, 350)) // let it draw the tab
    const img = await win.webContents.capturePage()
    if (img.isEmpty()) throw new Error("Couldn't capture the Terminal window.")
    return img.toJPEG(85)
  }

  /** The Terminal window on screen, in physical pixels (for the phone's live view), shown and in front. */
  viewRect(): { left: number; top: number; width: number; height: number } {
    const win = this.window()
    if (win.isMinimized()) win.restore()
    if (!win.isVisible()) win.showInactive()
    const r = screen.dipToScreenRect(win, win.getBounds())
    return { left: r.x, top: r.y, width: r.width, height: r.height }
  }

  /** Keys from the phone's live view, into the shell on screen (else the newest running one). */
  typeIntoShell(data: string): boolean {
    const on = this.sessions.get(this.shown ?? -1)
    const s = on?.kind === 'shell' && on.alive ? on : [...this.sessions.values()].filter((x) => x.kind === 'shell' && x.alive).pop()
    if (!s?.pty) return false
    s.pty.write(data)
    return true
  }

  /** A tap from the phone's live view (physical screen pixels), delivered to THIS window only: it can switch
   *  tabs, place the cursor or select, but can never land on another window (like the confirmation dialog). */
  tap(x: number, y: number, right: boolean): boolean {
    const win = this.win
    if (!win || win.isDestroyed() || !win.isVisible()) return false
    const p = screen.screenToDipPoint({ x, y })
    const c = win.getContentBounds()
    const at = { x: Math.round(p.x - c.x), y: Math.round(p.y - c.y) }
    if (at.x < 0 || at.y < 0 || at.x >= c.width || at.y >= c.height) return false
    const button = right ? 'right' : 'left'
    win.webContents.sendInputEvent({ type: 'mouseMove', ...at })
    win.webContents.sendInputEvent({ type: 'mouseDown', ...at, button, clickCount: 1 })
    win.webContents.sendInputEvent({ type: 'mouseUp', ...at, button, clickCount: 1 })
    return true
  }

  dispose(): void {
    for (const s of this.sessions.values()) s.pty?.kill()
  }

  // ── inside ──

  private add(kind: ConsoleTab['kind'], title: string, cwd: string): Session {
    const s: Session = { id: this.nextId++, kind, title, cwd, alive: true, screen: new Terminal({ cols: 120, rows: 30, scrollback: 5000, allowProposedApi: true }), raw: '', lastData: Date.now() }
    this.sessions.set(s.id, s)
    this.sendTabs()
    return s
  }

  private output(s: Session, data: string): void {
    s.lastData = Date.now()
    s.screen.write(data)
    s.raw += data
    if (s.raw.length > MAX_REPLAY) s.raw = s.raw.slice(-MAX_REPLAY)
    if (this.ready && this.win && !this.win.isDestroyed()) this.win.webContents.send(IPC.consoleData, s.id, data)
  }

  private flush(s: Session): Promise<void> {
    return new Promise((r) => s.screen.write('', r))
  }

  private lines(s: Session, from: number): string {
    const b = s.screen.buffer.active
    const out: string[] = []
    for (let y = Math.max(0, from); y < b.length; y++) out.push(b.getLine(y)?.translateToString(true) ?? '')
    while (out.length && !out[out.length - 1].trim()) out.pop()
    const text = out.join('\n')
    return text.length > 8000 ? '…' + text.slice(-8000) : text
  }

  private shell(id: number | undefined): Session {
    const shells = [...this.sessions.values()].filter((s) => s.kind === 'shell' && s.alive)
    const s = id === undefined ? shells[shells.length - 1] : this.sessions.get(id)
    if (!s) throw new Error(id === undefined ? 'No terminal is open. Open one with open_terminal first.' : `There is no terminal tab ${id}.`)
    if (s.kind !== 'shell') throw new Error(`Tab ${s.id} is a Claude log; it can only be read.`)
    if (!s.alive) throw new Error(`The shell in tab ${s.id} has exited. Open a new one.`)
    return s
  }

  private latest(): Session | undefined {
    return [...this.sessions.values()].pop()
  }

  private close(id: number): void {
    const s = this.sessions.get(id)
    if (!s) return
    s.pty?.kill()
    s.screen.dispose()
    this.sessions.delete(id)
    for (const [k, v] of this.claudeTabs) if (v === id) this.claudeTabs.delete(k)
    this.sendTabs()
  }

  private trim(): void {
    // ponytail: drops the oldest finished tab, then the oldest at all; fine for a dozen tabs
    if (this.sessions.size < MAX_TABS) return
    const all = [...this.sessions.values()]
    this.close((all.find((s) => !s.alive || s.kind === 'claude') ?? all[0]).id)
  }

  private tab(s: Session): ConsoleTab {
    return { id: s.id, kind: s.kind, title: s.title, cwd: s.cwd, alive: s.alive }
  }

  private sendTabs(): void {
    if (this.ready && this.win && !this.win.isDestroyed()) this.win.webContents.send(IPC.consoleTabs, this.list())
  }

  private window(): BrowserWindow {
    if (this.win && !this.win.isDestroyed()) return this.win
    const area = screen.getPrimaryDisplay().workArea
    const width = Math.min(1000, area.width - 40), height = Math.min(640, area.height - 40)
    const win = new BrowserWindow({
      width,
      height,
      x: Math.round(area.x + (area.width - width) / 2),
      y: Math.round(area.y + (area.height - height) / 2),
      show: false,
      title: 'Dreamwalker Terminal',
      autoHideMenuBar: true,
      backgroundColor: this.background(),
      webPreferences: { preload: join(__dirname, '../preload/console.js'), contextIsolation: true, nodeIntegration: false, sandbox: true }
    })
    win.webContents.on('will-navigate', (e) => e.preventDefault())
    win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
    // Closing the window only hides it: the shells keep running and Orbi can keep using them.
    win.on('close', (e) => {
      if (!quitting) {
        e.preventDefault()
        win.hide()
      }
    })
    win.on('closed', () => {
      this.win = null
      this.ready = false
    })
    this.ready = false
    if (process.env.ELECTRON_RENDERER_URL) void win.loadURL(`${process.env.ELECTRON_RENDERER_URL}/console.html`)
    else void win.loadFile(join(__dirname, '../renderer/console.html'))
    this.win = win
    return win
  }
}

let quitting = false
export const markQuitting = (): void => {
  quitting = true
}
