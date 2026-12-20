import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { drawMarks, labelSize, legend, planMarks } from './marks.ts'
import { parseElementBoxes, parseElements, type BoxedElement, type ShotMap } from './pcmap.ts'

const el = (id: number, type: string, name: string, left: number, top: number, width: number, height: number): BoxedElement => ({
  id, type, name, x: Math.round(left + width / 2), y: Math.round(top + height / 2), enabled: true, left, top, width, height
})

describe('numbered boxes on a window screenshot', () => {
  // A 2000 × 1000 physical window at (500, 300), sent as a 1000 × 500 picture.
  const map: ShotMap = { what: 'Notepad', window: 'Notepad', left: 500, top: 300, scale: 0.5, width: 1000, height: 500 }

  it('maps a control from screen pixels into the picture', () => {
    const [m] = planMarks([el(1, 'Button', 'Save', 700, 400, 100, 40)], map)
    assert.deepEqual({ x: m.x, y: m.y, w: m.w, h: m.h }, { x: 100, y: 50, w: 50, h: 20 })
    assert.equal(m.id, 1)
  })

  it('skips tiny, off-picture and window-sized controls, clips the rest', () => {
    const marks = planMarks([
      el(1, 'Button', 'tiny', 600, 400, 8, 8), // 4×4 in the picture
      el(2, 'Button', 'gone', 100, 100, 100, 40), // left of the window
      el(3, 'Document', 'page', 500, 300, 2000, 1000), // the whole window
      el(4, 'Button', 'edge', 2400, 1200, 400, 200) // half outside: clipped
    ], map)
    assert.deepEqual(marks.map((m) => m.id), [4])
    assert.deepEqual({ x: marks[0].x, y: marks[0].y, w: marks[0].w, h: marks[0].h }, { x: 950, y: 450, w: 50, h: 50 })
  })

  it('caps the count, buttons and boxes before list rows, and keeps the ids', () => {
    const rows = Array.from({ length: 10 }, (_, i) => el(i + 1, 'ListItem', `row ${i}`, 600, 400 + i * 50, 300, 40))
    const marks = planMarks([...rows, el(11, 'Edit', 'Search', 1200, 400, 300, 40), el(12, 'Button', 'Go', 1600, 400, 100, 40)], map, 4)
    assert.deepEqual(marks.map((m) => m.id), [1, 2, 11, 12])
  })

  it("moves a number when its spot is taken by another's", () => {
    // Two controls on top of each other: the second number goes elsewhere.
    const marks = planMarks([el(1, 'Button', 'a', 700, 400, 200, 80), el(2, 'Button', 'b', 700, 400, 200, 80)], map)
    const [a, b] = marks
    const hit = a.lx < b.lx + b.lw && b.lx < a.lx + a.lw && a.ly < b.ly + b.lh && b.ly < a.ly + a.lh
    assert.equal(hit, false)
    assert.ok(b.lx >= 0 && b.ly >= 0 && b.lx + b.lw <= map.width && b.ly + b.lh <= map.height)
  })

  it('draws a box and white digits on a BGRA bitmap', () => {
    const w = 40, h = 30
    const bmp = Buffer.alloc(w * h * 4) // black
    const { w: lw, h: lh } = labelSize(1)
    drawMarks(bmp, w, h, [{ id: 1, x: 5, y: 5, w: 30, h: 20, lx: 5, ly: 5, lw, lh }])
    const px = (x: number, y: number) => [...bmp.subarray((y * w + x) * 4, (y * w + x) * 4 + 4)]
    assert.deepEqual(px(34, 15), [220, 90, 0, 255]) // right edge, colour 1 (0,90,220) as BGRA
    assert.deepEqual(px(20, 15), [0, 0, 0, 0]) // inside the box: untouched
    // "1": its top row is 010, so the middle column is white and the left one is label colour.
    assert.deepEqual(px(5 + 2 + 2, 5 + 2), [255, 255, 255, 255])
    assert.deepEqual(px(5 + 2, 5 + 2), [220, 90, 0, 255])
    drawMarks(bmp, w, h, [{ id: 99, x: 30, y: 25, w: 20, h: 20, lx: 35, ly: 25, lw: 20, lh: 14 }]) // past the edge: no crash
  })

  it('legend: number, type and short name', () => {
    const els = [el(3, 'Button', 'Save', 700, 400, 100, 40), el(7, 'Edit', 'x'.repeat(60), 900, 400, 100, 40)]
    const lines = legend(els, planMarks(els, map))
    assert.equal(lines[0], '3 Button "Save"')
    assert.ok(lines[1].startsWith('7 Edit "xxx') && lines[1].length < 55)
  })

  it('the boxes come from the same list (same ids) as pc_ui_elements', () => {
    const out = 'Button\tInstall\t100\t200\t80\t30\t1\nButton\t\t0\t0\t1\t1\t1\nEdit\tSearch apps\t10\t10\t300\t24\t1\n'
    const boxes = parseElementBoxes(out)
    assert.deepEqual(boxes.map((b) => b.id), parseElements(out).map((e) => e.id))
    assert.deepEqual({ ...boxes[1] }, { id: 2, type: 'Edit', name: 'Search apps', x: 160, y: 22, enabled: true, left: 10, top: 10, width: 300, height: 24 })
  })
})
