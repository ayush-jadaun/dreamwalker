// The laptop's half of the phone's live screen view (liveScreen.ts has the session rules): what a frame
// is, what a tap or a key does, the Ledger line for each, and the badge that shows it's happening.
//
// - Frames: the main screen, 1000 px wide, JPEG quality 50 (~60-120 KB), via screenFrame.
// - Clicks map through pcmap (DPI aware), with the mapping of the frame the phone was looking at.
// - pcinput refuses to click or type into Dreamwalker's own windows (incl. the confirmation dialog and
//   this badge), so the phone can't answer its own questions with a tap.
// - Every input action is written to the Ledger (tool "phone_screen"). Typed text is NOT stored, only
//   its length: this is where passwords get typed.

import { BrowserWindow, screen } from 'electron'
import { randomUUID } from 'node:crypto'
import { regionFrame, resolveWindowTitle, screenFrame } from './hands/screen'
import { bringToFront, clickAt, parseRect, tapKey, typeText, windowRect } from './hands/pcinput'
import { fractionToPhysical, type ShotMap } from './hands/pcmap'
import type { Ledger } from './ledger/ledger'
import type { LiveScreenHooks, ScreenInput, ScreenKey } from './liveScreen'

type Rect = { left: number; top: number; width: number; height: number }
const PTY_KEYS: Record<ScreenKey, string> = { enter: '\r', backspace: '\x7f', escape: '\x1b', tab: '\t' }

export function screenShareHooks(o: {
  approve: () => Promise<boolean>
  ledger: () => Ledger | null
  onStop: () => void // the badge's Stop
  /** Orbi's Terminal window: where it is, and typing into its shell (our own windows refuse pcinput). */
  terminal?: { rect(): Rect; type(data: string): boolean; tap(x: number, y: number, right: boolean): boolean }
}): LiveScreenHooks {
  let map: ShotMap | null = null // the latest frame's mapping
  // What the phone follows: the whole screen, one app's window (by its title), or the Terminal window.
  let follow: { kind: 'screen' } | { kind: 'window'; title: string } | { kind: 'terminal' } = { kind: 'screen' }
  return {
    approve: o.approve,
    async capture() {
      let f: { jpeg: Buffer; map: ShotMap }
      if (follow.kind === 'screen') f = await screenFrame(1000, 50)
      else {
        const rect: Rect | null = follow.kind === 'terminal' ? (o.terminal?.rect() ?? null) : parseRect((await windowRect(follow.title)).rect)
        // Closed or minimised: show the whole screen rather than a stale picture.
        f = rect ? await regionFrame(rect, 1000, 50).catch(() => screenFrame(1000, 50)) : await screenFrame(1000, 50)
      }
      map = f.map
      return f.jpeg
    },
    async target(window) {
      if (!window || /^(screen|whole screen|desktop|everything)$/i.test(window)) {
        follow = { kind: 'screen' }
        return 'Live: the whole screen'
      }
      if (/^(terminal|orbi terminal|dreamwalker terminal)$/i.test(window)) {
        if (!o.terminal) throw new Error('The Terminal window is not available.')
        o.terminal.rect() // shows it
        follow = { kind: 'terminal' }
        return 'Live: Terminal (tap a tab or the text; typing goes into the shell shown)'
      }
      const title = await resolveWindowTitle(window)
      if (typeof title !== 'string') throw new Error(title.error)
      await bringToFront(title).catch(() => undefined) // in front, so nothing covers it
      follow = { kind: 'window', title }
      return `Live: ${title}`
    },
    async input(i) {
      const ledger = o.ledger()
      const { args, description } = describe(i)
      const id = ledger?.begin({ callId: `screen-${randomUUID()}`, tool: 'phone_screen', args, risk: 'high', description, source: 'remote' })
      let result: Record<string, unknown>
      try {
        result = await run(i)
      } catch (err) {
        result = { ok: false, error: err instanceof Error ? err.message : String(err) }
      }
      if (id !== undefined) ledger?.finish(id, result.ok ? 'done' : 'failed', result)
    },
    onChange: (viewing) => (viewing ? showBadge(o.onStop) : hideBadge())
  }

  async function run(i: ScreenInput): Promise<Record<string, unknown>> {
    if (i.op === 'click') {
      if (!map) return { ok: false, error: 'no frame yet' }
      const p = fractionToPhysical(map, i.x, i.y)
      if (follow.kind === 'terminal' && o.terminal) {
        return o.terminal.tap(p.x, p.y, i.right) ? { ok: true, at: p, into: 'terminal' } : { ok: false, error: 'that point is outside the Terminal window' }
      }
      const { clicked } = await clickAt(p.x, p.y, i.right, 1)
      return clicked ? { ok: true, at: p } : { ok: false, error: "that point is on Dreamwalker's own window" }
    }
    if (follow.kind === 'terminal' && o.terminal) {
      const ok = o.terminal.type(i.op === 'type' ? i.text : PTY_KEYS[i.key])
      return ok ? { ok: true, into: 'terminal' } : { ok: false, error: 'No shell is running in the Terminal window' }
    }
    const done = i.op === 'type' ? (await typeText(i.text, false)).typed : i.key === 'enter' ? (await typeText('', true)).typed : (await tapKey(i.key)).pressed
    return done ? { ok: true } : { ok: false, error: 'Dreamwalker itself is in front, so nothing was typed' }
  }
}

function describe(i: ScreenInput): { args: Record<string, unknown>; description: string } {
  if (i.op === 'click') {
    const at = `(${Math.round(i.x * 100)}%, ${Math.round(i.y * 100)}%)`
    return { args: { op: 'click', x: i.x, y: i.y, right: i.right }, description: `Phone live view: ${i.right ? 'right-click' : 'click'} at ${at} of the screen` }
  }
  if (i.op === 'type') return { args: { op: 'type', length: i.text.length }, description: `Phone live view: type ${i.text.length} character${i.text.length === 1 ? '' : 's'}` }
  return { args: { op: 'key', key: i.key }, description: `Phone live view: press ${i.key}` }
}

// ── The badge: a small always-on-top bar at the top of the screen while the phone is watching, with Stop.
// Kept out of the frames (content protection), and taps on it from the phone are refused (our window).
let badge: BrowserWindow | null = null
const BADGE_HTML = `<!doctype html><meta charset="utf-8"><title>Phone is viewing this screen</title>
<body style="margin:0;font:13px system-ui,Segoe UI,sans-serif;background:#2a1a0d;color:#F2B54A;display:flex;align-items:center;gap:10px;padding:0 6px 0 12px;height:100vh;border:1px solid #F2B54A;box-sizing:border-box;-webkit-app-region:drag">
<span style="flex:1">● Your phone can see and control this screen</span>
<button onclick="window.close()" style="-webkit-app-region:no-drag;font:inherit;font-weight:600;border:0;border-radius:6px;padding:5px 12px;background:#F0705A;color:#fff">Stop</button></body>`

function showBadge(onStop: () => void): void {
  if (badge && !badge.isDestroyed()) return
  const { workArea } = screen.getDisplayNearestPoint(screen.getCursorScreenPoint()) // the screen the user is on
  const width = 380
  const w = new BrowserWindow({
    width,
    height: 40,
    x: workArea.x + Math.round((workArea.width - width) / 2),
    y: workArea.y + 8,
    frame: false,
    resizable: false,
    minimizable: false,
    maximizable: false,
    skipTaskbar: true,
    alwaysOnTop: true,
    show: false,
    webPreferences: { sandbox: true, contextIsolation: true }
  })
  badge = w
  w.setContentProtection(true)
  w.setAlwaysOnTop(true, 'screen-saver')
  w.once('ready-to-show', () => w.showInactive())
  w.on('closed', () => {
    if (badge !== w) return // closed by hideBadge: the session already ended
    badge = null
    onStop()
  })
  void w.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(BADGE_HTML)}`)
}

function hideBadge(): void {
  const w = badge
  badge = null
  if (w && !w.isDestroyed()) w.destroy()
}
