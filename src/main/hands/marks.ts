// NUMBERED BOXES on a window screenshot ("Set-of-Mark"): each control Windows describes gets a thin box and a
// number, the same id pc_click / pc_type take as `element`. Gemini then clicks by NUMBER instead of guessing a
// pixel (its guesses were often 10–50 px off). Pure (no Electron): unit-tested in marks.test.ts.
//
// Drawn straight into the picture's raw BGRA bitmap (Electron's nativeImage.toBitmap) with a tiny built-in
// digit font: no image library needed.

import type { BoxedElement, ShotMap } from './pcmap'

export const MAX_MARKS = 80
const S = 2 // digit pixel size: 3×5 font → 6×10 px digits. Raise it if Gemini misreads the numbers.
const PAD = 2
const MIN_SIDE = 6 // smaller than this in the picture: no box (still clickable by id)

export interface Mark {
  id: number
  x: number // the control's box in IMAGE pixels
  y: number
  w: number
  h: number
  lx: number // its number label
  ly: number
  lw: number
  lh: number
}

// Things you press or type into first; lists, tree rows and documents only if there's room.
const RANK: Record<string, number> = { Edit: 0, ComboBox: 0, Button: 0, SplitButton: 0, CheckBox: 0, RadioButton: 0, Hyperlink: 1, MenuItem: 1, TabItem: 1, ListItem: 2, TreeItem: 2, DataItem: 2, Document: 3 }

export function labelSize(id: number): { w: number; h: number } {
  const n = String(id).length
  return { w: n * 4 * S - S + 2 * PAD, h: 5 * S + 2 * PAD }
}

const overlaps = (a: { x: number; y: number; w: number; h: number }, b: { x: number; y: number; w: number; h: number }): boolean =>
  a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h

// Which controls get a box, where in the picture, and where each number goes.
export function planMarks(els: BoxedElement[], map: ShotMap, max = MAX_MARKS): Mark[] {
  const boxes = els
    .map((e) => {
      // Physical screen pixels → picture pixels (the inverse of toPhysical), clipped to the picture.
      const x0 = Math.max(0, Math.round((e.left - map.left) * map.scale)), y0 = Math.max(0, Math.round((e.top - map.top) * map.scale))
      const x1 = Math.min(map.width, Math.round((e.left + e.width - map.left) * map.scale)), y1 = Math.min(map.height, Math.round((e.top + e.height - map.top) * map.scale))
      return { e, x: x0, y: y0, w: x1 - x0, h: y1 - y0 }
    })
    // Too small to see, off the picture, or most of the window (a browser's page = Document): no box.
    .filter((b) => b.w >= MIN_SIDE && b.h >= MIN_SIDE && b.w * b.h <= map.width * map.height * 0.4)
  const chosen = boxes
    .map((b, order) => ({ b, order }))
    .sort((p, q) => (RANK[p.b.e.type] ?? 2) - (RANK[q.b.e.type] ?? 2) || p.order - q.order)
    .slice(0, max)
    .map((p) => p.b)
    .sort((p, q) => p.e.id - q.e.id)
  const placed: { x: number; y: number; w: number; h: number }[] = []
  return chosen.map((b) => {
    const { w: lw, h: lh } = labelSize(b.e.id)
    // Inside the top-left corner, else just above it, else the other corners: the first spot no other number covers.
    const spots = [
      { x: b.x, y: b.y },
      { x: b.x, y: b.y - lh },
      { x: b.x + b.w - lw, y: b.y },
      { x: b.x, y: b.y + b.h - lh },
      { x: b.x + b.w - lw, y: b.y + b.h - lh }
    ].map((p) => ({ x: Math.max(0, Math.min(map.width - lw, p.x)), y: Math.max(0, Math.min(map.height - lh, p.y)), w: lw, h: lh }))
    const spot = spots.find((s) => !placed.some((o) => overlaps(s, o))) ?? spots[0] // ponytail: crowded spots overlap; fine for ≤80
    placed.push(spot)
    return { id: b.e.id, x: b.x, y: b.y, w: b.w, h: b.h, lx: spot.x, ly: spot.y, lw, lh }
  })
}

// 3×5 digits, one row per 3 bits.
const FONT = [
  [7, 5, 5, 5, 7], [2, 6, 2, 2, 7], [7, 1, 7, 4, 7], [7, 1, 7, 1, 7], [5, 5, 7, 1, 1],
  [7, 4, 7, 1, 7], [7, 4, 7, 5, 7], [7, 1, 1, 1, 1], [7, 5, 7, 5, 7], [7, 5, 7, 1, 7]
]
// Dark, saturated colours: white digits stay readable on them, and neighbours differ.
const COLOURS: [number, number, number][] = [[220, 20, 60], [0, 90, 220], [0, 140, 60], [170, 0, 170], [210, 100, 0], [0, 120, 140]]

// Draws onto a BGRA bitmap (what nativeImage.toBitmap() gives on Windows), in place.
export function drawMarks(bgra: Buffer, width: number, height: number, marks: Mark[]): void {
  const put = (x: number, y: number, [r, g, b]: [number, number, number]): void => {
    if (x < 0 || y < 0 || x >= width || y >= height) return
    const i = (y * width + x) * 4
    bgra[i] = b
    bgra[i + 1] = g
    bgra[i + 2] = r
    bgra[i + 3] = 255
  }
  const fill = (x: number, y: number, w: number, h: number, c: [number, number, number]): void => {
    for (let yy = y; yy < y + h; yy++) for (let xx = x; xx < x + w; xx++) put(xx, yy, c)
  }
  for (const m of marks) {
    const c = COLOURS[m.id % COLOURS.length]
    // 2 px outline, so JPEG doesn't smear it away.
    fill(m.x, m.y, m.w, 2, c)
    fill(m.x, m.y + m.h - 2, m.w, 2, c)
    fill(m.x, m.y, 2, m.h, c)
    fill(m.x + m.w - 2, m.y, 2, m.h, c)
  }
  for (const m of marks) {
    const c = COLOURS[m.id % COLOURS.length]
    fill(m.lx, m.ly, m.lw, m.lh, c)
    String(m.id).split('').forEach((d, k) => {
      const ox = m.lx + PAD + k * 4 * S
      FONT[Number(d)].forEach((row, ry) => {
        for (let rx = 0; rx < 3; rx++) if (row & (4 >> rx)) fill(ox + rx * S, m.ly + PAD + ry * S, S, S, [255, 255, 255])
      })
    })
  }
}

// "3 Button Save · 7 Edit Search" for the tool result: lets Gemini match a number to a control.
export function legend(els: BoxedElement[], marks: Mark[]): string[] {
  const byId = new Map(els.map((e) => [e.id, e]))
  return marks.map((m) => {
    const e = byId.get(m.id)!
    const name = e.name.length > 40 ? `${e.name.slice(0, 39)}…` : e.name
    return `${m.id} ${e.type}${name ? ` "${name}"` : ''}${e.enabled ? '' : ' (disabled)'}`
  })
}
