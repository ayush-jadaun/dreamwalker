// The phone's live screen view end to end: the real relay, the real bridge with fake capture/input hooks,
// and a fake phone using the PWA's calls (POST /screen, GET /frame).
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { after, before, describe, it } from 'node:test'
import { startPhoneBridge, type PhoneBridge } from './phoneBridge.ts'
import { liveScreen, parseScreenInput, type ScreenInput } from './liveScreen.ts'

process.env.PORT = '0'
const relayMod = await import('../../relay/server.ts')
const base = `http://127.0.0.1:${await relayMod.listening}`
const token = randomBytes(24).toString('base64url')
const q = (path: string, t = token): string => `${base}${path}${path.includes('?') ? '&' : '?'}token=${encodeURIComponent(t)}`
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms))
const waitFor = async <T>(fn: () => T | undefined | false, what: string, ms = 5000): Promise<T> => {
  const end = Date.now() + ms
  for (;;) {
    const v = fn()
    if (v) return v
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`)
    await sleep(20)
  }
}
const screen = (body: unknown, t = token) =>
  fetch(q('/screen', t), { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })
const frame = async (afterN = 0, t = token): Promise<{ status: number; n: number; body: string }> => {
  const r = await fetch(q(`/frame?after=${afterN}`, t))
  return { status: r.status, n: Number(r.headers.get('x-frame') ?? 0), body: Buffer.from(await r.arrayBuffer()).toString() }
}

describe('parseScreenInput', () => {
  it('lets through only taps inside the picture, text and the four keys', () => {
    assert.deepEqual(parseScreenInput({ op: 'click', x: 0.5, y: 1, right: true }), { op: 'click', x: 0.5, y: 1, right: true })
    assert.deepEqual(parseScreenInput({ op: 'click', x: 0, y: 0 }), { op: 'click', x: 0, y: 0, right: false })
    assert.equal(parseScreenInput({ op: 'type', text: 'x'.repeat(900) })?.op, 'type')
    assert.equal((parseScreenInput({ op: 'type', text: 'x'.repeat(900) }) as { text: string }).text.length, 500)
    assert.deepEqual(parseScreenInput({ op: 'key', key: 'escape' }), { op: 'key', key: 'escape' })
    for (const bad of [{ op: 'click', x: 1.2, y: 0 }, { op: 'click', x: '0.5', y: 0.5 }, { op: 'type', text: '' }, { op: 'key', key: 'alt+f4' }, { op: 'run', cmd: 'x' }]) {
      assert.equal(parseScreenInput(bad), null, JSON.stringify(bad))
    }
  })
})

describe('following one app', () => {
  it('switches only while on, and tells the phone what it shows (or why not)', async () => {
    const asked: string[] = []
    const told: Array<[string, string | undefined]> = []
    const ls = liveScreen(
      {
        approve: async () => true,
        capture: async () => Buffer.from('f'),
        input: () => {},
        target: async (w) => {
          asked.push(w)
          if (w === 'nope') throw new Error('No window matches "nope".')
          return `Live: ${w}`
        },
        fps: 50
      },
      async () => {},
      (st, msg) => told.push([st, msg])
    )
    await ls.message({ op: 'target', window: 'chrome' }) // before the yes: dropped
    assert.deepEqual(asked, [])
    await ls.message({ op: 'start' })
    await ls.message({ op: 'target', window: '  Chrome  ' })
    await ls.message({ op: 'target', window: 'nope' })
    await ls.message({ op: 'target', window: 42 }) // wrong shape: dropped
    ls.stop('done')
    assert.deepEqual(asked, ['Chrome', 'nope'])
    assert.deepEqual(told.filter(([, m]) => m?.startsWith('Live') || m?.startsWith('✕')), [['on', 'Live: Chrome'], ['on', '✕ No window matches "nope".']])
  })
})

describe('live screen view through the relay', () => {
  const inputs: ScreenInput[] = []
  const events: Record<string, unknown>[] = []
  const changes: boolean[] = []
  let approve = false
  let asked = 0
  let captures = 0
  let inFlight = 0
  let maxInFlight = 0
  let bridge: PhoneBridge
  const ac = new AbortController()
  let beating: NodeJS.Timeout | null = null
  const beat = (on: boolean): void => {
    if (beating) clearInterval(beating)
    beating = on ? setInterval(() => void screen({ op: 'beat' }), 150) : null
  }
  const screenEvents = (state: string) => events.filter((e) => e.type === 'screen' && e.state === state)

  before(async () => {
    bridge = startPhoneBridge({
      token,
      relayUrl: base,
      port: null,
      onCommand: () => {},
      screen: {
        approve: async () => {
          asked++
          return approve
        },
        capture: async () => {
          inFlight++
          maxInFlight = Math.max(maxInFlight, inFlight)
          await sleep(30) // a slowish capture: frames must never pile up
          inFlight--
          return Buffer.from(`frame-${++captures}`)
        },
        input: (i) => void inputs.push(i),
        onChange: (v) => void changes.push(v),
        fps: 20,
        idleMs: 600
      }
    })
    await waitFor(() => bridge.status.relayOnline, 'the laptop to connect')
    void (async () => {
      const res = await fetch(q('/events'), { signal: ac.signal })
      const reader = res.body!.pipeThrough(new TextDecoderStream()).getReader()
      let buf = ''
      for (;;) {
        const { value, done } = await reader.read()
        if (done) return
        buf += value
        let i: number
        while ((i = buf.indexOf('\n\n')) >= 0) {
          for (const line of buf.slice(0, i).split('\n')) if (line.startsWith('data: ')) events.push(JSON.parse(line.slice(6)))
          buf = buf.slice(i + 2)
        }
      }
    })().catch(() => {})
    await waitFor(() => events.find((e) => e.type === 'laptop'), 'the phone stream')
  })
  after(() => {
    beat(false)
    ac.abort()
    bridge.stop()
    relayMod.server.closeAllConnections()
    relayMod.server.close()
  })

  it('nothing streams, and input is dropped, before the laptop says yes', async () => {
    await screen({ op: 'click', x: 0.5, y: 0.5 })
    await screen({ op: 'start' })
    await waitFor(() => screenEvents('off').length, 'the no')
    assert.equal(asked, 1)
    assert.match(String(screenEvents('off')[0].msg), /not allowed/)
    await sleep(150)
    assert.equal(captures, 0)
    assert.equal((await frame()).status, 204)
    assert.deepEqual(inputs, [])
  })

  it('after a yes, frames flow, newest only, one capture at a time', async () => {
    approve = true
    await screen({ op: 'start' })
    beat(true)
    await waitFor(() => screenEvents('on').length, 'the session to start')
    assert.deepEqual(changes, [true])
    await waitFor(() => captures >= 5, 'a few frames')
    const a = await frame()
    assert.equal(a.status, 200)
    assert.match(a.body, /^frame-\d+$/)
    // Latest-only: what the phone gets is (about) the newest capture, never an old one from a queue.
    assert.ok(Number(a.body.slice(6)) >= captures - 1, `${a.body} vs ${captures} captures`)
    assert.equal((await frame(a.n + 1000)).status, 204) // nothing newer than what the phone has
    let b = await frame(a.n)
    for (let i = 0; b.status !== 200 && i < 100; i++) b = (await sleep(20), await frame(a.n))
    assert.equal(b.status, 200)
    assert.ok(b.n > a.n)
    assert.equal(maxInFlight, 1)
  })

  it('a second start in the same session is not asked again', async () => {
    await screen({ op: 'start' })
    await sleep(100)
    assert.equal(asked, 2) // the no, then the yes
  })

  it("the phone's taps, text and keys reach the laptop; bad ones don't", async () => {
    await screen({ op: 'click', x: 0.25, y: 0.75, right: true })
    await screen({ op: 'click', x: 7, y: 0.5 })
    await screen({ op: 'type', text: 'hello' })
    await screen({ op: 'key', key: 'enter' })
    await screen({ op: 'key', key: 'win+r' })
    await waitFor(() => inputs.length >= 3, 'the input')
    await sleep(100)
    assert.deepEqual(inputs, [
      { op: 'click', x: 0.25, y: 0.75, right: true },
      { op: 'type', text: 'hello' },
      { op: 'key', key: 'enter' }
    ])
  })

  it('without a valid pairing code: no frames, no input', async () => {
    assert.equal((await fetch(`${base}/frame`)).status, 401)
    assert.equal((await frame(0, 'short')).status, 401)
    const other = 'Q'.repeat(40) // a valid-looking code: another (empty) room
    assert.equal((await frame(0, other)).status, 204)
    assert.equal((await screen({ op: 'click', x: 0.1, y: 0.1 }, other)).status, 503)
    assert.equal((await fetch(`${base}/laptop/frame?token=${other}`, { method: 'PUT', body: 'x' })).status, 409)
    await sleep(100)
    assert.equal(inputs.length, 3)
  })

  it('when the heartbeat stops, the laptop stops streaming, and input is dropped', async () => {
    beat(false)
    await waitFor(() => screenEvents('off').length >= 2, 'the session to end', 3000)
    assert.match(String(screenEvents('off').at(-1)?.msg), /stopped watching/)
    assert.deepEqual(changes, [true, false])
    await sleep(100)
    const n = captures
    await sleep(300)
    assert.equal(captures, n)
    await screen({ op: 'type', text: 'too late' })
    await sleep(100)
    assert.equal(inputs.length, 3)
  })

  it("the phone's Stop ends it at once, and a new session asks again", async () => {
    await screen({ op: 'start' })
    beat(true)
    await waitFor(() => screenEvents('on').length >= 3, 'a new session') // 2 so far: the yes, and the same-session start
    assert.equal(asked, 3)
    await screen({ op: 'stop' })
    await waitFor(() => screenEvents('off').length >= 3, 'the stop')
    beat(false)
    await sleep(100)
    const n = captures
    await sleep(200)
    assert.equal(captures, n)
  })

  it('the laptop can end it too (its Stop button)', async () => {
    await screen({ op: 'start' })
    beat(true)
    await waitFor(() => screenEvents('on').length >= 4, 'a session')
    bridge.stopScreen('Live view stopped on the laptop.')
    await waitFor(() => screenEvents('off').some((e) => e.msg === 'Live view stopped on the laptop.'), 'the stop')
    beat(false)
  })

  it('frames are never kept in the history a newly opened phone gets', async () => {
    const res = await fetch(q('/events'))
    const reader = res.body!.pipeThrough(new TextDecoderStream()).getReader()
    let text = ''
    const stop = setTimeout(() => void reader.cancel(), 300)
    try {
      for (;;) {
        const { value, done } = await reader.read()
        if (done) break
        text += value
      }
    } catch {
      /* cancelled */
    }
    clearTimeout(stop)
    assert.doesNotMatch(text, /frame-|"type":"screen"/)
  })
})
