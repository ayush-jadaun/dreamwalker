// Where a click lands, and which clicks always ask. Pure (no Electron): unit-tested in pcmap.test.ts.
//
// Screenshots are sent SMALLER than the screen (1280 px wide, or a window up to 1600 × 1200), and Windows
// on a 150% display has two kinds of pixels ("physical" vs "scaled"). Gemini picks a point in OUR image;
// clicking needs the PHYSICAL screen pixel. So every screenshot records how its image maps to the screen.

export interface ShotMap {
  what: string // "the main screen" or a window title
  window?: string // set when it's ONE window's picture: that window's title
  left: number // physical screen pixel of the image's top-left corner
  top: number
  scale: number // image pixels per physical pixel (< 1 when the image is smaller)
  width: number // image size
  height: number
}

// The latest screenshot's mapping (whole screen or a window): pc_click on a point uses it.
let lastShot: ShotMap | null = null
export const shots = {
  set: (map: ShotMap): void => {
    lastShot = map
  },
  get: (): ShotMap | null => lastShot
}

export function toPhysical(map: ShotMap, x: number, y: number): { x: number; y: number } {
  if (!Number.isFinite(x) || !Number.isFinite(y)) throw new Error('x and y must be numbers')
  if (x < 0 || y < 0 || x > map.width || y > map.height) {
    throw new Error(`(${Math.round(x)}, ${Math.round(y)}) is outside the last screenshot (${map.width}×${map.height}).`)
  }
  return { x: Math.round(map.left + x / map.scale), y: Math.round(map.top + y / map.scale) }
}

// The phone's live screen view sends a tap as a fraction of its picture (0..1 across, 0..1 down), so the
// phone never needs the picture's size. Same mapping as a screenshot point; the far edge stays on screen.
export function fractionToPhysical(map: ShotMap, fx: number, fy: number): { x: number; y: number } {
  if (!(fx >= 0 && fx <= 1 && fy >= 0 && fy <= 1)) throw new Error('The tap is outside the picture.')
  return toPhysical(map, Math.min(fx * map.width, map.width - 1), Math.min(fy * map.height, map.height - 1))
}

// Buttons whose click can't be taken back, or sends/spends something: ALWAYS asked, even inside a task
// the user already approved, with the button's name in the question.
const RISKY = /\b(delete|remove|send|pay|payment|buy|purchase|order|checkout|check out|submit|confirm|uninstall|format|erase|reset|sign out|log ?out|logout|transfer|withdraw|publish|post|tweet|share|discard|shut ?down|restart|empty (recycle bin|trash)|accept|agree|install)\b/i

export function isRiskyName(name: string): boolean {
  return RISKY.test(name)
}

export interface UiElement {
  id: number
  type: string // Button, Hyperlink, Edit, MenuItem…
  name: string
  x: number // centre, physical screen pixels
  y: number
  enabled: boolean
}

// The C# helper prints one element per line: type \t name \t left \t top \t width \t height \t enabled.
export function parseElements(out: string, max = 150): UiElement[] {
  return parseElementBoxes(out, max).map(({ left: _l, top: _t, width: _w, height: _h, ...e }) => e)
}

// The same list with each control's rectangle (physical pixels): the numbered boxes on a screenshot (marks.ts).
export type BoxedElement = UiElement & { left: number; top: number; width: number; height: number }
export function parseElementBoxes(out: string, max = 150): BoxedElement[] {
  const list: BoxedElement[] = []
  for (const line of out.split(/\r?\n/)) {
    const f = line.split('\t')
    if (f.length < 7) continue
    const [type, name, l, t, w, h, en] = f
    const [left, top, width, height] = [l, t, w, h].map(Number)
    if (![left, top, width, height].every(Number.isFinite) || width < 2 || height < 2) continue
    list.push({ id: list.length + 1, type, name: name.trim(), x: Math.round(left + width / 2), y: Math.round(top + height / 2), enabled: en === '1', left, top, width, height })
    if (list.length >= max) break
  }
  return list
}

// The latest element list (pc_ui_elements, or a marked window screenshot): pc_click / pc_type ids refer to it.
// nth = which of several same-named controls (press/focus find the control again by type + name + nth).
export type Listed = UiElement & { nth: number }
let lastListed: { title: string; items: Listed[] } | null = null
export const lists = {
  set: (title: string, items: UiElement[]): Listed[] => {
    const seen = new Map<string, number>()
    const numbered = items.map((e) => {
      const k = `${e.type}|${e.name}`
      const nth = seen.get(k) ?? 0
      seen.set(k, nth + 1)
      return { ...e, nth }
    })
    lastListed = { title, items: numbered }
    return numbered
  },
  get: (): { title: string; items: Listed[] } | null => lastListed
}

// pc_ui_elements' `find`: the controls whose names contain the most of the given words, best first,
// page order among equals. Words shorter than 2 letters are ignored ("a", "&").
export function matchElements<T extends UiElement>(items: T[], find: string, limit: number): T[] {
  // Whole words count double, word starts (3+ letters) once ("log" finds "Login"); never the middle of a word: "in" from
  // "Sign in" matched Minimize, Install and "View site information" (2026-12-20). Other browser tabs and the
  // window's own buttons go last unless asked for: "Log in" listed five "Flabs … Login" tabs first.
  const words = find.toLowerCase().split(/[^\p{L}\p{N}]+/u).filter((w) => w.length >= 2)
  if (words.length === 0) return items.slice(0, limit)
  const esc = (w: string): string => w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const res = words.map((w) => ({ whole: new RegExp(`(^|[^\\p{L}\\p{N}])${esc(w)}($|[^\\p{L}\\p{N}])`, 'iu'), start: w.length >= 3 ? new RegExp(`(^|[^\\p{L}\\p{N}])${esc(w)}`, 'iu') : null }))
  const chrome = /\btabs?\b|minimi[sz]e|maximi[sz]e|restore|close/i.test(find) ? null : /^(TabItem|TitleBar)$/
  const frame = /^(Minimize|Maximize|Restore|Close|View site information)$/
  return items
    .map((item, order) => {
      const score = res.reduce((n, r) => n + (r.whole.test(item.name) ? 2 : r.start?.test(item.name) ? 1 : 0), 0)
      const late = chrome !== null && (chrome.test(item.type) || frame.test(item.name))
      return { item, order, score, late }
    })
    .filter((x) => x.score > 0)
    .sort((a, b) => Number(a.late) - Number(b.late) || b.score - a.score || a.order - b.order)
    .slice(0, limit)
    .map((x) => x.item)
}
