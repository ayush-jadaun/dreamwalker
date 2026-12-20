// LIVE SCREEN VIEW: the phone sees the laptop's screen a few times a second and can tap, type and press a
// few keys. A FALLBACK for what Orbi's tools can't do, not a TeamViewer.
//
// Pure (no Electron), so the relay test drives it: the caller hands in approve / capture / input, and the
// bridge hands in publish (where a frame goes) and notify (an event to the phone).
//
// - Nothing streams until the laptop says yes (approve: the normal confirmation, once per session).
// - Only while a phone is watching: the phone beats every few seconds; silence for idleMs ends the session.
// - Latest-only: one frame at a time (capture, send, then the next), never a queue. A slow link just
//   gets fewer frames.
// - Input only while the session is on, and only these shapes; anything else is dropped.

export const SCREEN_KEYS = ['enter', 'backspace', 'escape', 'tab'] as const
export type ScreenKey = (typeof SCREEN_KEYS)[number]
export type ScreenInput =
  | { op: 'click'; x: number; y: number; right: boolean } // x, y = fractions of the picture (0..1)
  | { op: 'type'; text: string }
  | { op: 'key'; key: ScreenKey }

export interface LiveScreenHooks {
  approve(): Promise<boolean>
  capture(): Promise<Buffer>
  input(i: ScreenInput): Promise<void> | void
  /** Follow one app (a window title / program name, "terminal" = Orbi's Terminal) or "" = the whole screen. Returns what the phone is told. */
  target?(window: string): Promise<string>
  onChange?(viewing: boolean): void
  fps?: number // default 3
  idleMs?: number // no heartbeat for this long = stop; default 10 s
}

export type ScreenState = 'asking' | 'on' | 'off'

export interface LiveScreen {
  /** A message from the phone: {op: start | beat | stop | target | click | type | key, ...}. */
  message(body: Record<string, unknown>): Promise<void>
  /** End the session from the laptop side (the indicator's Stop, the bridge stopping). */
  stop(why: string): void
  readonly state: ScreenState
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms))

// The phone's input, checked: a wrong shape is null (never reaches the mouse or keyboard).
export function parseScreenInput(b: Record<string, unknown>): ScreenInput | null {
  const frac = (v: unknown): v is number => typeof v === 'number' && v >= 0 && v <= 1
  if (b.op === 'click' && frac(b.x) && frac(b.y)) return { op: 'click', x: b.x, y: b.y, right: b.right === true }
  if (b.op === 'type' && typeof b.text === 'string' && b.text.length > 0) return { op: 'type', text: b.text.slice(0, 500) }
  if (b.op === 'key' && SCREEN_KEYS.includes(b.key as ScreenKey)) return { op: 'key', key: b.key as ScreenKey }
  return null
}

export function liveScreen(
  hooks: LiveScreenHooks,
  publish: (jpeg: Buffer) => Promise<void>,
  notify: (state: ScreenState, msg?: string) => void
): LiveScreen {
  const frameMs = 1000 / (hooks.fps ?? 3)
  const idleMs = hooks.idleMs ?? 10_000
  let state: ScreenState = 'off'
  let lastBeat = 0
  let session = 0 // a stop + start must never leave two capture loops running

  const set = (s: ScreenState, msg?: string): void => {
    const was = state
    state = s
    notify(s, msg)
    if ((was === 'on') !== (s === 'on')) hooks.onChange?.(s === 'on')
  }

  async function loop(id: number): Promise<void> {
    while (state === 'on' && session === id) {
      if (Date.now() - lastBeat > idleMs) return void set('off', 'Live view ended: the phone stopped watching.')
      const t0 = Date.now()
      try {
        await publish(await hooks.capture())
      } catch (err) {
        console.error(`[screen] frame not sent: ${err instanceof Error ? err.message : String(err)}`)
      }
      await sleep(Math.max(20, frameMs - (Date.now() - t0)))
    }
  }

  async function start(): Promise<void> {
    if (state === 'on') return notify('on') // a reloaded page: same session, no second question
    if (state === 'asking') return
    const id = ++session
    set('asking', 'Waiting for a yes on the laptop…')
    let ok = false
    try {
      ok = await hooks.approve()
    } catch {
      ok = false
    }
    if (session !== id) return // stopped while asking (every stop moves the session on)
    if (!ok) return set('off', 'Live view was not allowed.')
    if (Date.now() - lastBeat > idleMs) return set('off') // the phone left while we asked
    set('on')
    void loop(id)
  }

  return {
    get state() {
      return state
    },
    async message(b) {
      switch (b.op) {
        case 'start':
          lastBeat = Date.now()
          return start()
        case 'beat':
          lastBeat = Date.now()
          return
        case 'stop':
          if (state !== 'off') {
            session++
            set('off', 'Live view stopped.')
          }
          return
      }
      if (state !== 'on') return // input before the yes, or after the end: dropped
      if (b.op === 'target') {
        if (typeof b.window !== 'string' || !hooks.target) return
        let msg: string
        try {
          msg = await hooks.target(b.window.trim().slice(0, 100))
        } catch (err) {
          msg = `✕ ${err instanceof Error ? err.message : String(err)}`
        }
        return notify('on', msg)
      }
      const i = parseScreenInput(b)
      if (i) await hooks.input(i)
    },
    stop(why) {
      if (state === 'off') return
      session++
      set('off', why)
    }
  }
}
