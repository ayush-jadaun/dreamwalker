// macOS plumbing for the tools, the twin of windows.ts + pcinput.ts. Only what ships with macOS: osascript
// (JavaScript for Automation, JXA, with its ObjC bridge to CoreGraphics / AppKit), `open`, `pmset`, zsh.
// Nothing to install.
//
// Same rule as the Windows side (process.ts): the scripts below are FIXED text. Every outside value (a
// window title, text to type, a pid) reaches the script as a DW_* environment variable, read with
// env('NAME'). Never as code, and not as osascript arguments either (an argument starting with "-" would
// be read as an osascript option).
//
// No Electron in this file: the pure helpers are unit-tested on plain Node (mac.test.ts). Callers that
// need the screen's scale factor or our own window ids (pcinput.ts) pass them in.
//
// UNTESTED ON A REAL MAC: written on Windows. The pure parts are tested; the JXA is not.

import { readdir } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { runProgram } from './process.ts'

export const isMac = process.platform === 'darwin'
export const NOT_SUPPORTED = 'This tool only works on Windows and macOS so far.'

// ── Running JXA ──
const PRELUDE = `ObjC.import('Foundation');
function env(k) { const v = $.NSProcessInfo.processInfo.environment.objectForKey('DW_' + k); return v.isNil() ? '' : v.js }
`

// Run one of OUR scripts (its body is the inside of `function run()`; it returns a string). Throws a readable
// error, with what to grant in System Settings when macOS refused (macError).
export async function jxa(body: string, data: Record<string, string> = {}, timeoutMs = 15_000): Promise<string> {
  const env: Record<string, string> = {}
  for (const [key, value] of Object.entries(data)) env[`DW_${key.toUpperCase()}`] = value
  const script = `${PRELUDE}function run() {\n${body}\n}`
  const r = await runProgram('/usr/bin/osascript', ['-l', 'JavaScript', '-e', script], { timeoutMs, maxOutputBytes: 512 * 1024, env })
  if (r.timedOut) throw new Error('macOS took too long to answer.')
  if (r.exitCode !== 0) throw new Error(macError(r.stderr || r.error || `osascript exited with ${r.exitCode}`))
  return r.stdout.trim()
}

// macOS privacy refusals → what the user has to switch on. Everything else: the first line, as is.
//   -1743            Automation ("not authorized to send Apple events to System Events")
//   -1719 / -25211   Accessibility ("not allowed assistive access")
//   1002             Accessibility, for keystrokes ("not allowed to send keystrokes")
export function macError(stderr: string): string {
  const text = stderr.trim()
  const where = 'System Settings → Privacy & Security'
  if (/-1743|not authori[sz]ed to send apple events/i.test(text)) {
    return `macOS blocked it: allow Orbi to control "System Events" in ${where} → Automation, then try again.`
  }
  if (/-1719|-25211|assistive access|not allowed to send keystrokes|\(1002\)/i.test(text)) {
    return `macOS blocked it: turn on Orbi in ${where} → Accessibility, then try again.`
  }
  if (/screen recording|-3801/i.test(text)) return `macOS blocked it: turn on Orbi in ${where} → Screen Recording, then restart Orbi.`
  const line = text.split(/\r?\n/).find((l) => l.trim()) ?? 'osascript failed'
  return line.replace(/^.*execution error:\s*/, '').trim()
}

// ── Coordinates ──
// The rest of the code works in "physical" pixels (pcmap.ts, screen.ts): Electron's DIP × scaleFactor of
// the PRIMARY display (screen.ts builds every ShotMap that way: left = bounds.x × sf, scale = image px per
// physical px). macOS input (CGEvent) and window geometry (CGWindowList) use POINTS, the same unit as
// Electron's DIPs on a Mac (both: top-left of the main display is 0,0, y grows down). So:
//   points   = physical / sf      (for clicking and scrolling)
//   physical = points × sf        (for window rectangles handed back to screen.ts / pc.ts)
// With the primary display's sf both ways, a point picked in a screenshot lands where it was seen. Not
// rounded: CGEvent takes fractional points, and rounding at sf 2 would move a click by up to a pixel.
export function toPoints(p: { x: number; y: number }, sf: number): { x: number; y: number } {
  if (!(sf > 0)) throw new Error('bad scale factor')
  return { x: p.x / sf, y: p.y / sf }
}

export function rectToPhysical(r: { x: number; y: number; w: number; h: number }, sf: number): string {
  return [r.x, r.y, r.w, r.h].map((v) => Math.round(v * sf)).join(',') // pcinput.parseRect's "l,t,w,h"
}

// ── Windows (the on-screen kind), from CGWindowList ──
// Front-to-back, every window on screen, any app. Titles need Screen Recording permission (Orbi needs it
// anyway for screenshots); without it they're empty and the app's name stands in.
export interface MacWindow {
  id: number // CGWindowID (Electron's getMediaSourceId() is "window:<id>:0")
  pid: number
  owner: string // the app's name
  title: string
  layer: number // 0 = normal app windows; menu bar, Dock, always-on-top windows are higher
  alpha: number
  x: number // points
  y: number
  w: number
  h: number
}

const WINDOWS_JS = `ObjC.import('CoreGraphics');
const list = ObjC.deepUnwrap(ObjC.castRefToObject($.CGWindowListCopyWindowInfo(1 | 16, 0))) || [];
return JSON.stringify(list.map((w) => ({ id: w.kCGWindowNumber, pid: w.kCGWindowOwnerPID, owner: w.kCGWindowOwnerName || '', title: w.kCGWindowName || '', layer: w.kCGWindowLayer, alpha: w.kCGWindowAlpha, b: w.kCGWindowBounds || {} })));`

export function parseWindows(json: string): MacWindow[] {
  const raw = JSON.parse(json || '[]') as { id: number; pid: number; owner: string; title: string; layer: number; alpha: number; b: { X?: number; Y?: number; Width?: number; Height?: number } }[]
  return raw.map((w) => ({
    id: Number(w.id),
    pid: Number(w.pid),
    owner: String(w.owner ?? ''),
    title: String(w.title ?? ''),
    layer: Number(w.layer) || 0,
    alpha: w.alpha === undefined ? 1 : Number(w.alpha),
    x: Number(w.b?.X) || 0,
    y: Number(w.b?.Y) || 0,
    w: Number(w.b?.Width) || 0,
    h: Number(w.b?.Height) || 0
  }))
}

export async function macWindows(): Promise<MacWindow[]> {
  return parseWindows(await jxa(WINDOWS_JS))
}

const label = (w: MacWindow): string => w.title || w.owner

// The app windows a person would call "open windows": normal layer, visible, not tiny (helper windows).
export function appWindows(list: MacWindow[]): { pid: number; process: string; title: string }[] {
  return list
    .filter((w) => w.layer === 0 && w.alpha > 0 && w.w >= 40 && w.h >= 40 && label(w))
    .map((w) => ({ pid: w.pid, process: w.owner, title: label(w) }))
}

// The window list_windows called `title` (a real title, or the app's name for an untitled one).
export function findTitled(list: MacWindow[], title: string): MacWindow | undefined {
  const normal = list.filter((w) => w.layer === 0 && w.alpha > 0)
  return normal.find((w) => w.title === title) ?? normal.find((w) => !w.title && w.owner === title)
}

// Is the window that would get a click at this point (points) one of OURS? Front to back:
//   - skip our click-through windows (the glow, the companion: `skip` = their ids), and invisible ones;
//   - one of ours (the confirmation dialog, the badge, the main window) → ours: refuse;
//   - a normal app window (layer 0) of another app → it gets the click;
//   - another app's menu bar / Dock / floating overlay → not trusted to shield us: keep looking.
// So it can only err towards refusing, never towards clicking our own dialog.
export function oursAt(list: MacWindow[], x: number, y: number, selfPid: number, skip: Set<number>): { ours: boolean; window?: MacWindow } {
  for (const w of list) {
    if (skip.has(w.id) || !(w.alpha > 0)) continue
    if (x < w.x || y < w.y || x >= w.x + w.w || y >= w.y + w.h) continue
    if (w.pid === selfPid) return { ours: true, window: w }
    if (w.layer === 0) return { ours: false, window: w }
  }
  return { ours: false }
}

// ── Focus / close ──
// Bring an app to the front (all macOS can do without Accessibility), and raise one of its windows by
// title if Accessibility allows. True if that app really is in front afterwards.
export async function macFocus(pid: number, title = ''): Promise<{ focused: boolean; title: string }> {
  return JSON.parse(
    await jxa(
      `ObjC.import('AppKit');
const pid = Number(env('PID')), title = env('TITLE');
const app = $.NSRunningApplication.runningApplicationWithProcessIdentifier(pid);
if (app.isNil()) throw new Error('that program is not running');
if (title) { try { const p = Application('System Events').processes.whose({ unixId: pid })[0]; p.windows.whose({ name: title })[0].actions.byName('AXRaise').perform() } catch (e) {} }
app.unhide; app.activateWithOptions(2);
delay(0.2);
return JSON.stringify({ focused: $.NSWorkspace.sharedWorkspace.frontmostApplication.processIdentifier === pid, title: title || ObjC.unwrap(app.localizedName) || '' });`,
      { pid: String(pid), title }
    )
  ) as { focused: boolean; title: string }
}

// Click a window's red close button (like Windows' WM_CLOSE: the app can still ask to save). By title; an
// untitled window (title '') = the app's front window. Needs Accessibility.
export async function macPressClose(pid: number, title: string): Promise<void> {
  await jxa(
    `const pid = Number(env('PID')), title = env('TITLE');
const p = Application('System Events').processes.whose({ unixId: pid })[0];
const w = title ? p.windows.whose({ name: title })[0] : p.windows[0];
w.buttons.whose({ subrole: 'AXCloseButton' })[0].click();
return 'ok';`,
    { pid: String(pid), title }
  )
}

// ── Mouse (CGEvent; points). Posting input needs Accessibility. ──
export async function macClick(x: number, y: number, right: boolean, count: number): Promise<void> {
  await jxa(
    `ObjC.import('CoreGraphics');
const pt = $.CGPointMake(Number(env('X')), Number(env('Y')));
const right = env('RIGHT') === '1', n = Math.max(1, Math.min(3, Number(env('COUNT')) || 1));
const down = right ? 3 : 1, up = right ? 4 : 2, btn = right ? 1 : 0;
$.CGEventPost(0, $.CGEventCreateMouseEvent(null, 5, pt, 0)); delay(0.04);
for (let i = 1; i <= n; i++) {
  const d = $.CGEventCreateMouseEvent(null, down, pt, btn); $.CGEventSetIntegerValueField(d, 1, i); $.CGEventPost(0, d);
  const u = $.CGEventCreateMouseEvent(null, up, pt, btn); $.CGEventSetIntegerValueField(u, 1, i); $.CGEventPost(0, u);
  delay(0.07);
}
return 'ok';`,
    { x: String(x), y: String(y), right: right ? '1' : '0', count: String(count) }
  )
}

// Windows scrolls 3 lines per notch; a CGEvent "line" is one line, so 3 per notch. Positive = up, as on Windows.
export const LINES_PER_NOTCH = 3
export async function macScroll(x: number, y: number, notches: number): Promise<void> {
  await jxa(
    `ObjC.import('CoreGraphics');
const pt = $.CGPointMake(Number(env('X')), Number(env('Y'))), lines = Number(env('LINES'));
$.CGEventPost(0, $.CGEventCreateMouseEvent(null, 5, pt, 0)); delay(0.04);
const ev = typeof $.CGEventCreateScrollWheelEvent2 === 'function' ? $.CGEventCreateScrollWheelEvent2(null, 1, 1, lines, 0, 0) : $.CGEventCreateScrollWheelEvent(null, 1, 1, lines);
$.CGEventSetLocation(ev, pt); $.CGEventPost(0, ev);
return 'ok';`,
    { x: String(x), y: String(y), lines: String(Math.round(notches * LINES_PER_NOTCH)) }
  )
}

// ── Keyboard (System Events; Accessibility). Every one refuses when Orbi itself is in front (`self` = our pid). ──
const FRONT_CHECK = `ObjC.import('AppKit');
if ($.NSWorkspace.sharedWorkspace.frontmostApplication.processIdentifier === Number(env('SELF'))) return 'ours';
const se = Application('System Events');`

// Type text where the cursor is. keystroke types characters (layout-aware); a newline = Return.
export async function macType(text: string, enter: boolean, selfPid: number): Promise<boolean> {
  const out = await jxa(
    `${FRONT_CHECK}
const parts = env('TEXT').split('\\n');
parts.forEach((part, i) => { if (i > 0) se.keyCode(36); if (part) se.keystroke(part) });
if (env('ENTER') === '1') se.keyCode(36);
return 'ok';`,
    { text: text.replace(/\r\n?/g, '\n'), enter: enter ? '1' : '0', self: String(selfPid) },
    60_000
  )
  return out === 'ok'
}

// One key (+ modifiers), `times` times. From toMacKeys(): code ≥ 0 = a key code, else `char` is typed.
export async function macKeys(k: MacKey, times: number, selfPid: number): Promise<boolean> {
  const out = await jxa(
    `${FRONT_CHECK}
const code = Number(env('CODE')), ch = env('CHAR'), mods = env('MODS') ? env('MODS').split(',') : [];
const opts = mods.length ? { using: mods } : {};
for (let i = 0; i < Number(env('TIMES')); i++) { if (code >= 0) se.keyCode(code, opts); else se.keystroke(ch, opts); delay(0.06) }
return 'ok';`,
    { code: String(k.code), char: k.char, mods: k.mods.join(','), times: String(times), self: String(selfPid) }
  )
  return out === 'ok'
}

export interface MacKey {
  code: number // macOS virtual key code, or -1 to type `char`
  char: string
  mods: string[] // System Events names: 'command down', 'option down', 'shift down'
}

const MAC_CODES: Record<string, number> = {
  enter: 36, return: 36, esc: 53, escape: 53, tab: 48, space: 49, backspace: 51, delete: 117, del: 117,
  up: 126, down: 125, left: 123, right: 124, home: 115, end: 119, pageup: 116, pagedown: 121,
  f1: 122, f2: 120, f3: 99, f4: 118, f5: 96, f6: 97, f7: 98, f8: 100, f9: 101, f10: 109, f11: 103, f12: 111
}
const MAC_CHARS: Record<string, string> = { plus: '=', minus: '-' } // Cmd+= is zoom in (Cmd++ needs Shift)
// "ctrl" means Command on a Mac: ctrl+t / ctrl+c / ctrl+s are the Windows habits for Cmd+T / Cmd+C / Cmd+S,
// and the harmless-key list (keymap.ts) is written in those names. cmd / command / option are accepted too.
const MAC_MODS: Record<string, string> = {
  ctrl: 'command down', control: 'command down', cmd: 'command down', command: 'command down',
  alt: 'option down', option: 'option down', shift: 'shift down'
}

// "ctrl+shift+t" → Cmd+Shift+T. Same input as keymap.toSendKeys, same refusals for unknown keys.
export function toMacKeys(keys: string): MacKey {
  const parts = keys.toLowerCase().split('+').map((k) => k.trim()).filter(Boolean)
  if (parts.length === 0) throw new Error('No key given.')
  const main = parts.pop()!
  const mods: string[] = []
  for (const m of parts) {
    const mod = MAC_MODS[m]
    if (!mod) throw new Error(`"${m}" isn't a key I can hold (use ctrl/cmd, alt/option or shift).`)
    if (mods.includes(mod)) throw new Error(`"${m}" is given twice.`)
    mods.push(mod)
  }
  if (MAC_CODES[main] !== undefined) return { code: MAC_CODES[main], char: '', mods }
  if (MAC_CHARS[main]) return { code: -1, char: MAC_CHARS[main], mods }
  if (/^[a-z0-9]$/.test(main)) return { code: -1, char: main, mods }
  throw new Error(`"${main}" isn't a key I know. Use a letter, a digit, F1–F12, or a name like enter, space, esc, up.`)
}

// ── Media keys: the hardware play/next/previous keys (NX system events), which reach whatever is playing ──
// (Music, Spotify, a browser tab), like Windows' media keys. macOS has no Stop key: stop = play/pause.
const NX_KEYS = { play_pause: 16, next: 17, previous: 18, stop: 16 } as const
export async function macMediaKey(action: keyof typeof NX_KEYS): Promise<void> {
  await jxa(
    `ObjC.import('AppKit'); ObjC.import('CoreGraphics');
const key = Number(env('KEY'));
for (const down of [true, false]) {
  const ev = $.NSEvent.otherEventWithTypeLocationModifierFlagsTimestampWindowNumberContextSubtypeData1Data2(14, $.NSMakePoint(0, 0), down ? 0xa00 : 0xb00, 0, 0, $(), 8, (key << 16) | ((down ? 0xa : 0xb) << 8), -1);
  $.CGEventPost(0, ev.CGEvent);
}
return 'ok';`,
    { key: String(NX_KEYS[action]) }
  )
}

// ── Volume (Standard Additions; no permission needed) ──
export function parseVolume(json: string): { level: number; muted: boolean } {
  const v = JSON.parse(json) as { level: unknown; muted: unknown }
  if (typeof v.level !== 'number') throw new Error("This sound output doesn't let macOS change its volume (e.g. HDMI or some USB speakers).")
  return { level: Math.round(v.level), muted: v.muted === true }
}

export async function macVolume(change: { level?: number; muted?: boolean } = {}): Promise<{ level: number; muted: boolean }> {
  return parseVolume(
    await jxa(
      `const app = Application.currentApplication(); app.includeStandardAdditions = true;
const level = env('LEVEL'), muted = env('MUTED');
if (level !== '') { const l = Number(level); if (!(l >= 0 && l <= 100)) throw new Error('level must be 0-100'); app.setVolume(null, { outputVolume: l }) }
if (muted !== '') app.setVolume(null, { outputMuted: muted === 'true' });
const s = app.getVolumeSettings();
return JSON.stringify({ level: s.outputVolume, muted: s.outputMuted });`,
      { level: change.level === undefined ? '' : String(change.level), muted: change.muted === undefined ? '' : String(change.muted) }
    )
  )
}

// ── Lock: Ctrl+Cmd+Q (the system's Lock Screen shortcut, Accessibility). If refused, sleep the display:
// that locks too when "require password after sleep" is on (the default). ──
export async function macLock(): Promise<string> {
  try {
    await jxa(`Application('System Events').keystroke('q', { using: ['control down', 'command down'] }); return 'ok';`)
    return 'Locked the Mac (the Lock Screen shortcut).'
  } catch {
    const r = await runProgram('/usr/bin/pmset', ['displaysleepnow'], { timeoutMs: 10_000, maxOutputBytes: 4096 })
    if (r.exitCode !== 0) throw new Error("macOS didn't let me lock the screen.")
    return 'Turned the display off; it locks if the Mac asks for the password after sleep (the default).'
  }
}

// ── Battery: `pmset -g batt` ──
// "Now drawing from 'AC Power'\n -InternalBattery-0 (id=1)\t95%; charging; 0:40 remaining present: true"
export function parseBattery(out: string): { percent: number; pluggedIn: boolean | null; minutesLeft: number | null } | null {
  const pct = /(\d+)%/.exec(out)
  if (!pct || !/InternalBattery/i.test(out)) return null
  const time = /(\d+):(\d+) remaining/.exec(out)
  const minutes = time ? Number(time[1]) * 60 + Number(time[2]) : null
  return {
    percent: Number(pct[1]),
    pluggedIn: /'AC Power'/.test(out) ? true : /'Battery Power'/.test(out) ? false : null,
    minutesLeft: minutes && minutes > 0 ? minutes : null
  }
}

export async function macBattery(): Promise<ReturnType<typeof parseBattery>> {
  const r = await runProgram('/usr/bin/pmset', ['-g', 'batt'], { timeoutMs: 8000, maxOutputBytes: 16 * 1024 })
  return parseBattery(r.stdout)
}

// ── Apps: the .app bundles in the usual folders; opened with `open -a` (Launch Services) ──
let appsCache: { at: number; apps: { name: string; appId: string }[] } | null = null
export async function macApps(): Promise<{ name: string; appId: string }[]> {
  if (appsCache && Date.now() - appsCache.at < 5 * 60_000) return appsCache.apps
  const dirs = ['/Applications', '/Applications/Utilities', '/System/Applications', '/System/Applications/Utilities', join(homedir(), 'Applications')]
  const apps: { name: string; appId: string }[] = []
  for (const dir of dirs) {
    const names = await readdir(dir).catch(() => [] as string[])
    for (const n of names) if (n.endsWith('.app')) apps.push({ name: n.slice(0, -4), appId: join(dir, n) })
  }
  appsCache = { at: Date.now(), apps }
  return apps
}

export async function macOpenApp(path: string): Promise<void> {
  const r = await runProgram('/usr/bin/open', ['-a', path], { timeoutMs: 15_000, maxOutputBytes: 16 * 1024 })
  if (r.exitCode !== 0) throw new Error(r.stderr.trim() || `couldn't open ${path}`)
}

// ── Commands: zsh instead of PowerShell ──
// A login shell (-l), so the user's PATH (Homebrew, nvm...) is there: an app started from the Dock gets
// only /usr/bin:/bin. The command travels as DATA ($DW_CMD) into a fixed wrapper, like on Windows; eval
// runs it as code because that is the tool's job (the human approved the exact text). 2>&1: errors in order.
export function zshCommand(command: string): { file: string; args: string[]; env: Record<string, string> } {
  return { file: '/bin/zsh', args: ['-lc', 'eval "$DW_CMD" 2>&1'], env: { DW_CMD: command } }
}
