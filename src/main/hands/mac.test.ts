import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { appWindows, findTitled, macError, oursAt, parseBattery, parseVolume, parseWindows, rectToPhysical, toMacKeys, toPoints, zshCommand, type MacWindow } from './mac.ts'
import { toPhysical, type ShotMap } from './pcmap.ts'

const win = (o: Partial<MacWindow>): MacWindow => ({ id: 1, pid: 100, owner: 'App', title: '', layer: 0, alpha: 1, x: 0, y: 0, w: 800, h: 600, ...o })

describe('mac: coordinates', () => {
  it('a point picked in a Retina screenshot lands on the same spot in points', () => {
    // 1440×900-point screen at scale 2 = 2880×1800 physical, sent as a 1280-wide picture (screen.ts wholeScreen).
    const sf = 2
    const shot: ShotMap = { what: 'the main screen', left: 0, top: 0, scale: 1280 / (1440 * sf), width: 1280, height: 800 }
    const physical = toPhysical(shot, 640, 400) // the middle of the picture
    assert.deepEqual(physical, { x: 1440, y: 900 })
    assert.deepEqual(toPoints(physical, sf), { x: 720, y: 450 }) // the middle of the screen, in points
    assert.deepEqual(toPoints({ x: 3, y: 5 }, 2), { x: 1.5, y: 2.5 }) // not rounded
    assert.deepEqual(toPoints({ x: 300, y: 200 }, 1), { x: 300, y: 200 }) // a non-Retina screen
    assert.throws(() => toPoints({ x: 1, y: 1 }, 0))
  })

  it('a window rect goes back to physical pixels, and a click in its picture lands inside it', () => {
    const w = win({ x: 100, y: 50, w: 800, h: 600 })
    const rect = rectToPhysical(w, 2)
    assert.equal(rect, '200,100,1600,1200')
    const [left, top, width] = rect.split(',').map(Number)
    // screen.ts oneWindow: picture 1600 wide of a 1600-physical-px window → scale 1.
    const shot: ShotMap = { what: 'x', window: 'x', left, top, scale: 1600 / width, width: 1600, height: 1200 }
    assert.deepEqual(toPoints(toPhysical(shot, 0, 0), 2), { x: 100, y: 50 }) // the window's corner, in points
    assert.deepEqual(toPoints(toPhysical(shot, 800, 600), 2), { x: 500, y: 350 }) // its middle
  })
})

describe('mac: windows', () => {
  const json = JSON.stringify([
    { id: 7, pid: 1, owner: 'Window Server', title: 'Menubar', layer: 25, alpha: 1, b: { X: 0, Y: 0, Width: 1440, Height: 24 } },
    { id: 8, pid: 200, owner: 'Google Chrome', title: 'YouTube', layer: 0, alpha: 1, b: { X: 0, Y: 24, Width: 1200, Height: 800 } },
    { id: 9, pid: 300, owner: 'Notes', title: '', layer: 0, alpha: 1, b: { X: 10, Y: 30, Width: 500, Height: 400 } },
    { id: 10, pid: 200, owner: 'Google Chrome', title: '', layer: 0, alpha: 1, b: { X: 0, Y: 0, Width: 10, Height: 10 } }
  ])
  const list = parseWindows(json)

  it('reads CGWindowList', () => {
    assert.equal(list.length, 4)
    assert.deepEqual(list[1], { id: 8, pid: 200, owner: 'Google Chrome', title: 'YouTube', layer: 0, alpha: 1, x: 0, y: 24, w: 1200, h: 800 })
  })

  it('lists app windows only, an untitled one under its app name', () => {
    assert.deepEqual(appWindows(list), [
      { pid: 200, process: 'Google Chrome', title: 'YouTube' },
      { pid: 300, process: 'Notes', title: 'Notes' }
    ])
  })

  it('finds a window by the title list_windows gave', () => {
    assert.equal(findTitled(list, 'YouTube')?.id, 8)
    assert.equal(findTitled(list, 'Notes')?.id, 9)
    assert.equal(findTitled(list, 'Menubar'), undefined) // not an app window
  })
})

describe('mac: never click our own windows', () => {
  const self = 500
  it('our dialog in front → ours', () => {
    const list = [win({ id: 1, pid: self, layer: 1000, x: 100, y: 100, w: 400, h: 200 }), win({ id: 2, pid: 9 })]
    assert.equal(oursAt(list, 150, 150, self, new Set()).ours, true)
    assert.equal(oursAt(list, 50, 50, self, new Set()).ours, false) // outside it: the app below
  })
  it('our click-through glow is skipped', () => {
    const list = [win({ id: 1, pid: self, layer: 1000, w: 1440, h: 900 }), win({ id: 2, pid: 9 })]
    assert.equal(oursAt(list, 10, 10, self, new Set([1])).ours, false)
    assert.equal(oursAt(list, 10, 10, self, new Set([1])).window?.id, 2)
  })
  it("another app's overlay or Dock doesn't shield our window", () => {
    const list = [win({ id: 1, pid: 9, layer: 20 }), win({ id: 2, pid: self, layer: 0 })]
    assert.equal(oursAt(list, 10, 10, self, new Set()).ours, true)
  })
  it('a normal app window in front of ours gets the click', () => {
    const list = [win({ id: 1, pid: 9, layer: 0 }), win({ id: 2, pid: self, layer: 0 })]
    assert.equal(oursAt(list, 10, 10, self, new Set()).ours, false)
  })
  it('invisible windows are skipped', () => {
    const list = [win({ id: 1, pid: 9, alpha: 0 }), win({ id: 2, pid: self })]
    assert.equal(oursAt(list, 10, 10, self, new Set()).ours, true)
  })
})

describe('mac: keys', () => {
  it('maps key names, ctrl = Command', () => {
    assert.deepEqual(toMacKeys('ctrl+shift+t'), { code: -1, char: 't', mods: ['command down', 'shift down'] })
    assert.deepEqual(toMacKeys('F11'), { code: 103, char: '', mods: [] })
    assert.deepEqual(toMacKeys('cmd+plus'), { code: -1, char: '=', mods: ['command down'] })
    assert.deepEqual(toMacKeys('alt+left'), { code: 123, char: '', mods: ['option down'] })
    assert.deepEqual(toMacKeys('enter'), { code: 36, char: '', mods: [] })
  })
  it('refuses what it does not know', () => {
    assert.throws(() => toMacKeys(''), /No key/)
    assert.throws(() => toMacKeys('win+d'), /can hold/)
    assert.throws(() => toMacKeys('ctrl+cmd+c'), /twice/)
    assert.throws(() => toMacKeys('ctrl+%'), /isn't a key/)
  })
})

describe('mac: errors, volume, battery, shell', () => {
  it('turns privacy refusals into what to switch on', () => {
    assert.match(macError('execution error: Error: Not authorized to send Apple events to System Events. (-1743)'), /Automation/)
    assert.match(macError('execution error: System Events got an error: osascript is not allowed assistive access. (-1719)'), /Accessibility/)
    assert.match(macError('execution error: Error: An error occurred. (-25211)'), /Accessibility/)
    assert.match(macError('osascript is not allowed to send keystrokes. (1002)'), /Accessibility/)
    assert.equal(macError('0:5: execution error: Error: that program is not running (-2700)'), 'Error: that program is not running (-2700)')
  })
  it('reads the volume, and says so when the output has none', () => {
    assert.deepEqual(parseVolume('{"level":49.6,"muted":false}'), { level: 50, muted: false })
    assert.throws(() => parseVolume('{"level":null,"muted":false}'), /doesn't let macOS/)
  })
  it('reads pmset -g batt', () => {
    assert.deepEqual(parseBattery("Now drawing from 'AC Power'\n -InternalBattery-0 (id=4653155)\t95%; charging; 0:40 remaining present: true"), { percent: 95, pluggedIn: true, minutesLeft: 40 })
    assert.deepEqual(parseBattery("Now drawing from 'Battery Power'\n -InternalBattery-0 (id=1)\t61%; discharging; (no estimate) present: true"), { percent: 61, pluggedIn: false, minutesLeft: null })
    assert.equal(parseBattery("Now drawing from 'AC Power'\n"), null) // a desktop Mac
  })
  it('runs commands in zsh with the command as data', () => {
    const z = zshCommand('echo "$HOME"; rm -rf /tmp/x')
    assert.equal(z.file, '/bin/zsh')
    assert.deepEqual(z.args, ['-lc', 'eval "$DW_CMD" 2>&1']) // fixed wrapper, the command is not in it
    assert.equal(z.env.DW_CMD, 'echo "$HOME"; rm -rf /tmp/x')
  })
})
