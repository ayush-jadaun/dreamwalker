import assert from 'node:assert/strict'
import { afterEach, beforeEach, describe, it, mock } from 'node:test'
import type { LinkEvents, ReconnectInfo, ToolCallRequest } from './link.ts'

// The link reads its endpoint/key at import: give it something (no network is ever used here).
process.env.AZURE_OPENAI_ENDPOINT ||= 'https://test.openai.azure.com'
process.env.AZURE_OPENAI_API_KEY ||= 'test-key'
const { AzureLink, callsOf, realtimeTools, realtimeUrl } = await import('./azure.ts')
type Sock = import('./azure.ts').RealtimeSocket

// A fake server socket: records what the link sends, and lets the test play the server.
class FakeSocket implements Sock {
  sent: Record<string, any>[] = []
  onmessage: Sock['onmessage'] = null
  onclose: Sock['onclose'] = null
  onerror: Sock['onerror'] = null
  closed = false
  send(data: string): void {
    this.sent.push(JSON.parse(data))
  }
  close(): void {
    if (this.closed) return
    this.closed = true
    this.onclose?.({ code: 1006, reason: '' })
  }
  server(ev: Record<string, unknown>): void {
    this.onmessage?.({ data: JSON.stringify(ev) })
  }
  types(): string[] {
    return this.sent.map((e) => (e.type === 'conversation.item.create' ? `item:${e.item.type}` : e.type))
  }
  // session.created → (link sends session.update) → session.updated: ready
  ready(): this {
    this.server({ type: 'session.created', session: { expires_at: 0 } })
    this.server({ type: 'session.updated' })
    return this
  }
}

const TOOLS = [
  { name: 'get_volume', description: 'Volume', parametersJsonSchema: { type: 'object', properties: {} } },
  { name: 'start_research', description: 'Research', parametersJsonSchema: { type: 'object', properties: { topic: { type: 'string' } } }, behavior: 'NON_BLOCKING' }
] as any[]

function setup(partial = () => '') {
  const sockets: FakeSocket[] = []
  const log = { calls: [] as ToolCallRequest[][], interrupted: 0, gen: 0, turn: 0, reconnected: [] as ReconnectInfo[], said: '', heard: [] as string[], audio: 0 }
  const events: LinkEvents = {
    onStatus: () => {},
    onAudio: () => log.audio++,
    onTurnComplete: () => log.turn++,
    onGenerationComplete: () => log.gen++,
    onToolCalls: (c) => log.calls.push(c),
    onToolCallsCancelled: () => {},
    onInterrupted: () => log.interrupted++,
    onTranscript: (role, text) => (role === 'model' ? (log.said += text) : log.heard.push(text)),
    onContextLost: () => assert.fail('the Azure link rebuilds context; it never reports it lost'),
    partialReply: partial,
    onReconnected: (info) => log.reconnected.push(info)
  }
  const link = new AzureLink(events, TOOLS, () => 'BE ORBI', () => {
    const s = new FakeSocket()
    sockets.push(s)
    return s
  })
  void link.connect()
  return { link, sockets, log, sock: () => sockets[sockets.length - 1] }
}

const done = (output: unknown[] = [], status = 'completed') => ({ type: 'response.done', response: { status, output } })
const call = (id: string, name: string, args = '{}') => ({ type: 'function_call', call_id: id, name, arguments: args })

describe('Azure link: pure helpers', () => {
  it('turns the tool menu into realtime function tools (JSON schema kept as is)', () => {
    assert.deepEqual(realtimeTools(TOOLS)[0], { type: 'function', name: 'get_volume', description: 'Volume', parameters: { type: 'object', properties: {} } })
    assert.deepEqual(realtimeTools([{ name: 'x' }] as any)[0].parameters, { type: 'object', properties: {} })
  })
  it('reads tool calls from response.done; bad JSON arguments become {}', () => {
    const calls = callsOf([{ type: 'message' }, call('c1', 'set_volume', '{"level":30}'), call('c2', 'oops', '{not json')])
    assert.deepEqual(calls, [
      { id: 'c1', name: 'set_volume', args: { level: 30 } },
      { id: 'c2', name: 'oops', args: {} }
    ])
  })
  it('builds the wss URL from the https endpoint', () => {
    assert.equal(realtimeUrl('https://r.openai.azure.com', 'gpt-realtime-2.1'), 'wss://r.openai.azure.com/openai/v1/realtime?model=gpt-realtime-2.1')
  })
})

describe('Azure link: one session', () => {
  it('sets up the session, and sends what was queued before it was ready (mic resampled to 24 kHz)', () => {
    const { link, sock } = setup()
    link.sendAudio(new Uint8Array(640)) // 20 ms at 16 kHz
    assert.equal(sock().sent.length, 0, 'nothing goes out before the session is set up')
    sock().ready()
    const update = sock().sent[0]
    assert.equal(update.type, 'session.update')
    assert.equal(update.session.instructions, 'BE ORBI')
    assert.equal(update.session.tools.length, 2)
    assert.equal(update.session.audio.input.format.rate, 24000)
    const append = sock().sent[1]
    assert.equal(append.type, 'input_audio_buffer.append')
    assert.ok(Math.abs(Buffer.from(append.audio, 'base64').length - 960) <= 2, '320 samples in, ~480 out')
  })

  it('a tool call: runs once, the result goes back as function output, then a reply is asked for', () => {
    const { link, sock, log } = setup()
    sock().ready()
    sock().server({ type: 'response.created' })
    sock().server(done([call('c1', 'get_volume')]))
    assert.deepEqual(log.calls, [[{ id: 'c1', name: 'get_volume', args: {} }]])
    assert.equal(log.gen, 1)
    assert.equal(log.turn, 1)
    link.sendToolResults([{ id: 'c1', name: 'get_volume', response: { ok: true, level: 40 }, parts: [{ inlineData: { mimeType: 'image/jpeg', data: 'AAA' } }] }])
    assert.deepEqual(sock().types().slice(1), ['item:function_call_output', 'item:message', 'response.create'])
    const image = sock().sent[2].item.content[1]
    assert.equal(image.image_url, 'data:image/jpeg;base64,AAA')
  })

  it('never asks for a second reply while one runs: it waits for response.done', () => {
    const { link, sock } = setup()
    sock().ready()
    sock().server({ type: 'response.created' })
    link.nudge('(note)')
    assert.ok(!sock().types().includes('response.create'))
    sock().server(done())
    assert.deepEqual(sock().types().slice(-1), ['response.create'])
  })

  it('a cancelled response (talked over) runs none of its tool calls', () => {
    const { sock, log } = setup()
    sock().ready()
    sock().server({ type: 'response.created' })
    sock().server(done([call('c1', 'get_volume')], 'cancelled'))
    assert.equal(log.calls.length, 0)
  })

  it('barge-in: speech while it talks stops playback and truncates what was not heard', () => {
    const { sock, log } = setup()
    sock().ready()
    sock().server({ type: 'response.created' })
    sock().server({ type: 'response.output_audio.delta', item_id: 'item9', delta: Buffer.alloc(4800).toString('base64') })
    sock().server({ type: 'input_audio_buffer.speech_started' })
    assert.equal(log.interrupted, 1)
    const truncate = sock().sent.find((e) => e.type === 'conversation.item.truncate')
    assert.equal(truncate?.item_id, 'item9')
    assert.ok(truncate.audio_end_ms >= 0 && truncate.audio_end_ms <= 100)
    // speaking when nothing is playing is just the user's turn, not an interruption
    sock().server(done([], 'cancelled'))
    sock().server({ type: 'input_audio_buffer.speech_started' })
    assert.equal(log.interrupted, 1)
  })

  it('background tool (WHEN_IDLE): answered "started" at once; the real result is a note, held while the user talks', () => {
    const { link, sock, log } = setup()
    sock().ready()
    sock().server({ type: 'response.created' })
    sock().server(done([call('b1', 'start_research', '{"topic":"phones"}')]))
    assert.equal(log.calls.length, 1)
    assert.deepEqual(sock().types().slice(1), ['item:function_call_output', 'response.create'])
    assert.equal(JSON.parse(sock().sent[1].output ?? sock().sent[1].item.output).ok, true)
    sock().server({ type: 'response.created' })
    sock().server(done())
    sock().server({ type: 'input_audio_buffer.speech_started' }) // the user talks
    link.sendToolResults([{ id: 'b1', name: 'start_research', response: { ok: true, file: 'x.docx' }, whenIdle: true }])
    const last = sock().sent[sock().sent.length - 1]
    assert.equal(last.item.type, 'message', 'a note, not a second output for the same call')
    assert.match(last.item.content[0].text, /background start_research call has finished/)
    assert.notEqual(sock().types().slice(-1)[0], 'response.create', 'not while the user is talking')
    sock().server({ type: 'response.created' }) // their turn's reply sees the note
    sock().server(done())
    assert.equal(sock().types().filter((t) => t === 'response.create').length, 1)
  })
})

describe('Azure link: reconnect (B6) without server-side resumption', () => {
  beforeEach(() => mock.timers.enable({ apis: ['setTimeout'] }))
  afterEach(() => mock.timers.reset())

  it('a tool result owed at the drop lands exactly once in the new session, and the tool is not run again', () => {
    const { link, sockets, sock, log } = setup()
    sock().ready()
    sock().server({ type: 'conversation.item.input_audio_transcription.completed', transcript: "what's the volume?" })
    sock().server({ type: 'response.created' })
    sock().server(done([call('c1', 'get_volume')]))
    sock().close() // the network dies while the tool runs
    link.sendToolResults([{ id: 'c1', name: 'get_volume', response: { ok: true, level: 40 } }]) // queued
    mock.timers.tick(600)
    assert.equal(sockets.length, 2, 'reconnected')
    sock().ready()
    const instructions: string = sock().sent[0].session.instructions
    assert.match(instructions, /^BE ORBI/)
    assert.match(instructions, /CONVERSATION SO FAR/)
    assert.match(instructions, /User: what's the volume\?/)
    assert.match(instructions, /You called the tool get_volume/)
    // the call is re-created (same id), then its result, then a reply
    assert.deepEqual(sock().types().slice(1), ['item:function_call', 'item:function_call_output', 'response.create'])
    assert.equal(sock().sent[1].item.call_id, 'c1')
    assert.equal(log.calls.length, 1, 'the tool ran once')
    assert.deepEqual(log.reconnected, [{ resumed: true, droppedUserInput: false, replayedTrigger: true }])
    // and after this reply completes nothing is left to re-send
    sock().server({ type: 'response.created' })
    sock().server(done())
    sock().close()
    mock.timers.tick(600)
    sock().ready()
    assert.deepEqual(sock().types(), ['session.update'])
  })

  it('what a completed response already took in is not re-sent', () => {
    const { link, sock } = setup()
    sock().ready()
    link.sayText('hello')
    sock().server({ type: 'response.created' })
    sock().server(done())
    sock().close()
    mock.timers.tick(600)
    sock().ready()
    assert.deepEqual(sock().types(), ['session.update'])
  })

  it('an unanswered typed question is re-sent; if the answer had started, it is held back instead', () => {
    let said = ''
    const { link, sock, log } = setup(() => said)
    sock().ready()
    link.sayText('count to ten')
    sock().close()
    mock.timers.tick(600)
    sock().ready()
    assert.deepEqual(sock().types().slice(1), ['item:message', 'response.create'])
    sock().server({ type: 'response.created' })
    sock().server({ type: 'response.output_audio_transcript.delta', delta: 'One, two' })
    said = 'One, two'
    sock().close()
    mock.timers.tick(600)
    sock().ready()
    assert.deepEqual(sock().types(), ['session.update'], 'not asked again from the start')
    assert.match(sock().sent[0].session.instructions, /cut off by a connection drop\): One, two/)
    assert.equal(log.reconnected[1].droppedUserInput, true)
  })

  it('mic audio that was only silence (no turn) is not replayed into the new session', () => {
    const { link, sock } = setup()
    sock().ready()
    link.sendAudio(new Uint8Array(640))
    sock().close()
    mock.timers.tick(600)
    sock().ready()
    assert.deepEqual(sock().types(), ['session.update'])
  })
})
