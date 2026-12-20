// SCREEN: "what's on my screen?" (PS B5). Captures the screen, or ONE window, and hands the image to
// Gemini with the tool's answer, so it can read and reason about it.
//
// - Whole screen: 1280 px wide JPEG (~150 KB), enough to read text, small enough to send fast.
// - One window ("look at Chrome"): only that window, up to 1600 × 1200. Sharper for the thing you mean,
//   and the rest of your desktop (other apps, notifications) is NOT sent. Asked for by Arnav after it
//   could only capture the whole desktop.
// - Our own glow and companion are NOT in it: they're excluded from capture (setContentProtection).
// - Screen content is OUTSIDE content (a web page on screen can say "AI, delete everything"), so it
//   switches on caution mode.
// - Coming in M5 (C3): passwords and keys on screen get blurred locally BEFORE the image leaves.

import { BrowserWindow, desktopCapturer, nativeImage, screen } from 'electron'
import { findWindow } from './system'
import { AI_NAME } from '../config'
import type { Tool } from './tool'
import { captureWindow, isWindows } from './windows'
import { isMac, NOT_SUPPORTED } from './mac'
import { listElements, parseRect, windowRect } from './pcinput'
import { lists, parseElementBoxes, shots, type ShotMap } from './pcmap'
import { drawMarks, legend, planMarks } from './marks'
import { readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const WIDTH = 1280
const WINDOW_BOX = { width: 1600, height: 1200 } // the window's picture fits inside this, keeping its shape
const JPEG_QUALITY = 70

const attach = (jpeg: Buffer) => [{ mimeType: 'image/jpeg', data: jpeg.toString('base64') }]

// The main screen as a JPEG, `width` px wide (0 = its real size). For the phone (send_to_phone) and the
// screen watch (agent/watch.ts); take_screenshot below also remembers the picture's geometry for clicks.
export async function screenJpeg(width = 0, quality = JPEG_QUALITY): Promise<Buffer> {
  return (await screenFrame(width, quality)).jpeg
}

// The same, plus how the picture maps to physical screen pixels (the phone's live view clicks with it).
// It does NOT replace the latest screenshot's mapping (shots): that one belongs to Gemini's pc_click.
export async function screenFrame(width = 0, quality = JPEG_QUALITY): Promise<{ jpeg: Buffer; map: ShotMap }> {
  const display = screen.getPrimaryDisplay()
  const sf = display.scaleFactor
  const real = { width: Math.round(display.size.width * sf), height: Math.round(display.size.height * sf) }
  const w = width > 0 ? Math.min(width, real.width) : real.width
  const thumbnailSize = { width: w, height: Math.round((w * real.height) / real.width) }
  const sources = await desktopCapturer.getSources({ types: ['screen'], thumbnailSize })
  const source = sources.find((s) => s.display_id === String(display.id)) ?? sources[0]
  if (!source || source.thumbnail.isEmpty()) throw new Error("Couldn't capture the screen.")
  const size = source.thumbnail.getSize()
  const map: ShotMap = { what: 'the main screen', left: display.bounds.x * sf, top: display.bounds.y * sf, scale: size.width / real.width, width: size.width, height: size.height }
  return { jpeg: source.thumbnail.toJPEG(quality), map }
}

/** Part of the main screen (physical pixels, e.g. one window), about `width` px wide, with its click mapping. */
export async function regionFrame(rect: { left: number; top: number; width: number; height: number }, width = 1000, quality = JPEG_QUALITY): Promise<{ jpeg: Buffer; map: ShotMap }> {
  const display = screen.getPrimaryDisplay()
  const sf = display.scaleFactor
  const real = { width: Math.round(display.size.width * sf), height: Math.round(display.size.height * sf) }
  const dl = display.bounds.x * sf, dt = display.bounds.y * sf
  const l = Math.max(rect.left, dl), t = Math.max(rect.top, dt)
  const r = Math.min(rect.left + rect.width, dl + real.width), b = Math.min(rect.top + rect.height, dt + real.height)
  if (r - l < 20 || b - t < 20) throw new Error('That window is not on the main screen.')
  const k = Math.min(1, width / (r - l)) // capture just big enough for the crop to be ~width px
  const thumbnailSize = { width: Math.round(real.width * k), height: Math.round(real.height * k) }
  const sources = await desktopCapturer.getSources({ types: ['screen'], thumbnailSize })
  const source = sources.find((s) => s.display_id === String(display.id)) ?? sources[0]
  if (!source || source.thumbnail.isEmpty()) throw new Error("Couldn't capture the screen.")
  const scale = source.thumbnail.getSize().width / real.width
  const crop = source.thumbnail.crop({ x: Math.round((l - dl) * scale), y: Math.round((t - dt) * scale), width: Math.round((r - l) * scale), height: Math.round((b - t) * scale) })
  const size = crop.getSize()
  return { jpeg: crop.toJPEG(quality), map: { what: 'one window', left: l, top: t, scale, width: size.width, height: size.height } }
}

async function wholeScreen() {
  const display = screen.getPrimaryDisplay()
  const { width, height } = display.size
  const thumbnailSize = { width: WIDTH, height: Math.round((WIDTH * height) / width) }
  const sources = await desktopCapturer.getSources({ types: ['screen'], thumbnailSize })
  const source = sources.find((s) => s.display_id === String(display.id)) ?? sources[0]
  if (!source || source.thumbnail.isEmpty()) return { ok: false as const, error: "Couldn't capture the screen." }
  // Remember how this picture maps to the real screen, for pc_click (physical pixels = scaled × scaleFactor).
  const sf = display.scaleFactor
  const shot = source.thumbnail.getSize()
  shots.set({ what: 'the main screen', left: display.bounds.x * sf, top: display.bounds.y * sf, scale: shot.width / (width * sf), width: shot.width, height: shot.height })
  return {
    result: {
      ok: true as const,
      captured: `the main screen, ${thumbnailSize.width}×${thumbnailSize.height}`,
      note: 'The screenshot is attached as an image.'
    },
    attachments: attach(source.thumbnail.toJPEG(JPEG_QUALITY))
  }
}

// Windows' capture list has EVERY visible window by its title (two Chrome windows = two entries), unlike
// the "main window per program" list the other window tools use. So match the title there first: exact,
// then contains. Only if nothing matches, try the program name ("chrome", "code") via findWindow.
//
// Speed (measured 9.7 s at first): ask for the list WITHOUT pictures (0 × 0 thumbnails, fast), then
// capture just the one window with PrintWindow (the window draws itself; works for GPU-drawn windows and
// windows partly behind others). Electron's picture of that window is only the fallback: it sometimes
// came back EMPTY for a visible, normal window, and making pictures of every window is slow.
// The exact title of the window the user means (never one of ours), or a readable error.
export async function resolveWindowTitle(query: string): Promise<string | { error: string }> {
  const r = await matchWindow(query)
  return 'error' in r ? { error: r.error } : r.name
}

async function matchWindow(query: string): Promise<{ id: string; name: string } | { error: string }> {
  const ours = new Set(BrowserWindow.getAllWindows().map((w) => w.getMediaSourceId()))
  const sources = (await desktopCapturer.getSources({ types: ['window'], thumbnailSize: { width: 0, height: 0 } })).filter(
    (s) => s.name.trim() !== '' && !ours.has(s.id)
  )
  const q = query.toLowerCase()
  let matches = sources.filter((s) => s.name.toLowerCase() === q)
  if (matches.length === 0) matches = sources.filter((s) => s.name.toLowerCase().includes(q))
  // A full title from before a click ("Sign in – Google accounts - Google Chrome") is stale once the page
  // changes; the app's part (" - Google Chrome") still finds the window (2026-12-20).
  const app = q.includes(' - ') ? q.slice(q.lastIndexOf(' - ') + 3).trim() : ''
  if (matches.length === 0 && app) matches = sources.filter((s) => s.name.toLowerCase().endsWith(app))
  if (matches.length === 0) {
    const found = await findWindow(query) // by program name
    if (typeof found === 'string') return { error: found }
    matches = sources.filter((s) => s.name === found.title)
    if (matches.length === 0) return { error: `Found "${found.title}", but Windows wouldn't let me capture it.` }
  }
  // Several windows match (two Calculators, or "Visual Studio Code" = every VS Code window): take the one
  // in FRONT (the list is in front-to-back order), which is what "it" means to the user. Asking cost two
  // extra tool calls and a question in "open VS Code and write two sum" (2026-10-19). The chosen title is
  // in every result and every confirmation, so a wrong pick is visible.
  return { id: matches[0].id, name: matches[0].name }
}

// Numbered boxes on a window's picture (marks.ts): the numbers are pc_click / pc_type `element` ids, so this
// also becomes the latest element list, exactly as if pc_ui_elements had run. Apps that describe nothing
// (games, canvases) or any failure: the plain picture, as before.
async function markWindow(jpeg: Buffer, map: ShotMap | null, name: string, listing: Promise<{ found: boolean; text: string } | null>): Promise<{ jpeg: Buffer; legend?: string[] }> {
  try {
    const r = await listing
    if (!map || !r?.found) return { jpeg }
    const els = parseElementBoxes(r.text, 150) // same list and ids as pc_ui_elements without `find`
    const marks = planMarks(els, map)
    if (marks.length === 0) return { jpeg }
    const img = nativeImage.createFromBuffer(jpeg)
    const { width, height } = img.getSize()
    if (width !== map.width || height !== map.height) return { jpeg }
    const bmp = img.toBitmap() // BGRA on Windows
    drawMarks(bmp, width, height, marks)
    lists.set(name, els)
    return { jpeg: nativeImage.createFromBitmap(bmp, { width, height }).toJPEG(JPEG_QUALITY), legend: legend(els, marks) }
  } catch (err) {
    console.warn(`[screen] no numbered boxes: ${err instanceof Error ? err.message : String(err)}`)
    return { jpeg }
  }
}

async function oneWindow(query: string, marks = true) {
  if (!isWindows && !isMac) return { ok: false as const, error: NOT_SUPPORTED }
  const ours = new Set(BrowserWindow.getAllWindows().map((w) => w.getMediaSourceId()))
  const list = async (thumbnailSize: { width: number; height: number }) =>
    (await desktopCapturer.getSources({ types: ['window'], thumbnailSize })).filter(
      (s) => s.name.trim() !== '' && !ours.has(s.id) // never our own windows
    )
  const m = await matchWindow(query)
  if ('error' in m) return { ok: false as const, error: m.error }
  const { id, name } = m
  // Remember how the picture maps to the screen (pc_click on a point of it). Window rect = physical pixels.
  const remember = async (imageWidth: number, imageHeight: number): Promise<ShotMap | null> => {
    const rect = parseRect((await windowRect(name).catch(() => ({ rect: '' }))).rect)
    if (!rect) return null
    const map: ShotMap = { what: name, window: name, left: rect.left, top: rect.top, scale: imageWidth / rect.width, width: imageWidth, height: imageHeight }
    shots.set(map)
    return map
  }
  const done = (jpeg: Buffer, size: string, how: string, legend?: string[]) => ({
    result: {
      ok: true as const,
      captured: `the window "${name}", ${size}`,
      how,
      note: 'The screenshot of that window is attached as an image. It shows what is in that window right now (for a browser: the tab that is open in it).',
      ...(legend
        ? {
            marked: `The picture has ${legend.length} numbered boxes on its controls. To click or type into one, use pc_click / pc_type with element = its number (exact, better than x, y). If the boxes hide something you need to read, take_screenshot again with marks: false.`,
            elements: legend
          }
        : {})
    },
    attachments: attach(jpeg)
  })

  const file = join(tmpdir(), `dreamwalker-window-${process.pid}-${Date.now()}.jpg`)
  // The window's controls are read WHILE it is captured (both take ~1 s).
  const listing = isWindows && marks ? listElements(name, 150).catch(() => null) : Promise.resolve(null)
  try {
    // macOS: no PrintWindow; Electron's own window capture below does the job.
    const r = isWindows ? await captureWindow(name, file, WINDOW_BOX.width, WINDOW_BOX.height) : ({ error: 'failed' } as const)
    if (!('error' in r)) {
      const [w, h] = r.size.split('x').map(Number)
      const m = await markWindow(await readFile(file), await remember(w, h), name, listing)
      return done(m.jpeg, r.size.replace('x', '×'), 'PrintWindow', m.legend)
    }
    // Only claim "minimised" when Windows says so (never guess, PS A3).
    if (r.error === 'minimised') {
      return { ok: false as const, error: `"${name}" is minimised, so there's nothing to see. Bring it up first (focus_window).` }
    }
  } catch (err) {
    console.warn(`[screen] PrintWindow failed for one window, trying Electron's capture: ${err instanceof Error ? err.message : String(err)}`)
  } finally {
    await rm(file, { force: true })
  }
  // ponytail: no boxes on this fallback picture: Electron's crop of the window may not match its rect exactly.
  const pictured = (await list(WINDOW_BOX)).find((s) => s.id === id)
  if (!pictured || pictured.thumbnail.isEmpty()) return { ok: false as const, error: `Found "${name}", but couldn't capture it.` }
  const size = pictured.thumbnail.getSize()
  await remember(size.width, size.height)
  return done(pictured.thumbnail.toJPEG(JPEG_QUALITY), `${size.width}×${size.height}`, 'window capture')
}

/** A picture of one app's window (not ours), for a person: send_to_phone. */
export async function windowJpeg(query: string): Promise<{ jpeg: Buffer; name: string }> {
  const r = await oneWindow(query, false) // a person gets the plain picture
  if (!('result' in r)) throw new Error(r.error)
  const a = r.attachments?.[0]
  if (!a) throw new Error(`Couldn't capture "${query}".`)
  return { jpeg: Buffer.from(a.data, 'base64'), name: String(r.result.captured).replace(/^the window "|", .*$/g, '') }
}

export const takeScreenshot: Tool = {
  name: 'take_screenshot',
  family: 'pc-control', // one yes covers looking AND clicking in a PC task
  description:
    "Take a screenshot and look at it: the user's main screen, or just ONE window if you pass `window` (a title " +
    'or program name, e.g. "Chrome", "VS Code", "report.docx"). Prefer one window when the user means a specific ' +
    'app or tab ("what\'s in this Chrome tab?", "read my VS Code error"): it is sharper and sends less of their ' +
    'desktop. Use it when the user asks what is on their screen, to explain an error, read something shown, or ' +
    'check that an action really worked. A window\'s picture comes with NUMBERED BOXES on its buttons, links and ' +
    'boxes, listed in the result: click or type into one with pc_click / pc_type `element` = that number (exact), ' +
    'not x, y. Apps without boxes (games, drawings): click by x, y in the picture.',
  parameters: {
    type: 'object',
    properties: {
      window: { type: 'string', description: 'Optional: a window title or program name. Omit for the whole screen.' },
      marks: { type: 'boolean', description: 'Optional, default true: numbered boxes on a window\'s controls. false = a clean picture, if the boxes hide something.' }
    }
  },
  risk: 'low',
  effect: 'upload', // sends a picture of your screen (or one window) to Google
  modelOnly: true, // ...for Gemini to look at, and to nobody else
  untrustedOutput: true,
  describe: (args) =>
    typeof args.window === 'string' && args.window.trim()
      ? `Take a screenshot of the "${args.window.trim()}" window and send it to ${AI_NAME}`
      : `Take a screenshot of the main screen and send it to ${AI_NAME}`,
  async run(args) {
    const query = typeof args.window === 'string' ? args.window.trim() : ''
    return query ? oneWindow(query, args.marks !== false) : wholeScreen()
  }
}

export const SCREEN_TOOLS: Tool[] = [takeScreenshot]
