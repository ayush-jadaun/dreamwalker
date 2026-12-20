// SMOKE TEST against the real Azure OpenAI resource in .env, from plain Node (no Electron, no mic).
//   node --import ./scripts/smoke/register.mjs scripts/smoke/azure-smoke.ts
// Costs real tokens (a few cents). Uses the app's REAL tool list, instructions and AzureLink; tools are
// never run: each call gets a fake result. Prints token usage per step. Never prints the key.

import { AZURE } from '../../src/main/config.ts'
import { AzureLink, type RealtimeSocket } from '../../src/main/link/azure.ts'
import { systemInstruction, type LinkEvents, type ToolCallRequest } from '../../src/main/link/link.ts'
import { registerTools, toolDeclarations } from '../../src/main/hands/index.ts'
import { ledgerTools } from '../../src/main/hands/ledgerTools.ts'
import { phoneTools } from '../../src/main/hands/phone.ts'
import { remoteTools } from '../../src/main/hands/remote.ts'
import { routineTools } from '../../src/main/hands/routines.ts'
import { taskTools } from '../../src/main/hands/taskTools.ts'
import { researchTools, plan } from '../../src/main/agent/research.ts'
import { azureJudge } from '../../src/main/agent/watch.ts'
import { draftDocument } from '../../src/main/agent/writer.ts'
import { azureAsk } from '../../src/main/agent/azureText.ts'
import { searchWeb } from '../../src/main/hands/web.ts'
import { summarise } from '../../src/main/memory.ts'
import { deflateSync } from 'node:zlib'

const none = (() => undefined) as never
registerTools(ledgerTools({ ledger: () => null, findTool: () => undefined }))
registerTools(phoneTools({} as never))
registerTools(remoteTools(() => undefined))
registerTools(routineTools(none))
registerTools(taskTools(none))
registerTools(researchTools(none))
const tools = toolDeclarations()
const instructions = systemInstruction('Orbi')

// ── a tiny PNG (solid colour), no image library needed ──
function png(w: number, h: number, rgb: [number, number, number]): Buffer {
  const table = Array.from({ length: 256 }, (_, n) => {
    let c = n
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
    return c >>> 0
  })
  const crc = (b: Buffer): number => {
    let c = 0xffffffff
    for (const x of b) c = table[(c ^ x) & 255] ^ (c >>> 8)
    return (c ^ 0xffffffff) >>> 0
  }
  const chunk = (type: string, data: Buffer): Buffer => {
    const len = Buffer.alloc(4)
    len.writeUInt32BE(data.length)
    const body = Buffer.concat([Buffer.from(type), data])
    const c = Buffer.alloc(4)
    c.writeUInt32BE(crc(body))
    return Buffer.concat([len, body, c])
  }
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(w, 0)
  ihdr.writeUInt32BE(h, 4)
  ihdr[8] = 8
  ihdr[9] = 2
  const raw = Buffer.alloc((w * 3 + 1) * h)
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) raw.set(rgb, y * (w * 3 + 1) + 1 + x * 3)
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ihdr), chunk('IDAT', deflateSync(raw)), chunk('IEND', Buffer.alloc(0))])
}

// ── the realtime session, with the usage of every response counted ──
const usage = { input: 0, output: 0, audioIn: 0, audioOut: 0, textIn: 0, cachedIn: 0, imageIn: 0 }
function openCounting(url: string, apiKey: string): RealtimeSocket {
  const ws = new WebSocket(url, { headers: { 'api-key': apiKey } })
  const w: RealtimeSocket = { send: (d) => ws.send(d), close: () => ws.close(), onmessage: null, onclose: null, onerror: null }
  ws.onmessage = (m) => {
    const ev = JSON.parse(String(m.data)) as { type: string; response?: { usage?: any; status?: string; status_details?: unknown }; error?: unknown }
    if (ev.type === 'response.done') {
      const u = ev.response?.usage ?? {}
      usage.input += u.input_tokens ?? 0
      usage.output += u.output_tokens ?? 0
      usage.audioIn += u.input_token_details?.audio_tokens ?? 0
      usage.textIn += u.input_token_details?.text_tokens ?? 0
      usage.imageIn += u.input_token_details?.image_tokens ?? 0
      usage.cachedIn += u.input_token_details?.cached_tokens ?? 0
      usage.audioOut += u.output_token_details?.audio_tokens ?? 0
      if (ev.response?.status !== 'completed') console.log(`   (response ${ev.response?.status}: ${JSON.stringify(ev.response?.status_details)})`)
    }
    if (ev.type === 'error') console.log(`   server error: ${JSON.stringify(ev.error)}`)
    w.onmessage?.(m)
  }
  ws.onclose = (e) => w.onclose?.({ code: e.code, reason: e.reason })
  ws.onerror = (e) => w.onerror?.(e)
  return w
}

interface Run {
  link: AzureLink
  said: string
  heard: string[]
  calls: ToolCallRequest[]
  audioBytes: number
  audio: Buffer[]
  turns: number
  reconnects: unknown[]
  connected: boolean
}
function startLink(): Run {
  const run: Run = { link: null as never, said: '', heard: [], calls: [], audioBytes: 0, audio: [], turns: 0, reconnects: [], connected: false }
  const events: LinkEvents = {
    onStatus: (s, d) => {
      run.connected = s === 'connected'
      console.log(`   [status] ${s}${d ? `: ${d}` : ''}`)
    },
    onAudio: (pcm) => {
      run.audioBytes += pcm.length
      run.audio.push(Buffer.from(pcm))
    },
    onTurnComplete: () => run.turns++,
    onGenerationComplete: () => {},
    onToolCalls: (c) => {
      run.calls.push(...c)
      for (const x of c) console.log(`   [tool call] ${x.name} ${JSON.stringify(x.args)}`)
    },
    onToolCallsCancelled: () => {},
    onInterrupted: () => console.log('   [interrupted]'),
    onTranscript: (role, text) => (role === 'model' ? (run.said += text) : run.heard.push(text)),
    onContextLost: () => console.log('   [context lost]'),
    partialReply: () => '',
    onReconnected: (info) => {
      run.reconnects.push(info)
      console.log(`   [reconnected] ${JSON.stringify(info)}`)
    }
  }
  run.link = new AzureLink(events, tools, () => instructions, openCounting)
  void run.link.connect()
  return run
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms))
async function until(what: string, ok: () => boolean, ms = 30_000): Promise<void> {
  const end = Date.now() + ms
  while (!ok()) {
    if (Date.now() > end) throw new Error(`timed out waiting for: ${what}`)
    await sleep(100)
  }
}
// A reply is complete once it has spoken and the turn closed with no new call pending.
async function reply(run: Run, fromTurn: number): Promise<string> {
  const start = run.said.length
  await until('a spoken reply', () => run.turns > fromTurn && run.said.length > start && run.audioBytes > 0, 40_000)
  await sleep(1500)
  return run.said.slice(start).trim()
}
const usageLine = (): string =>
  `tokens so far: in ${usage.input} (text ${usage.textIn}, audio ${usage.audioIn}, image ${usage.imageIn}, cached ${usage.cachedIn}), out ${usage.output} (audio ${usage.audioOut})`

async function realtime(): Promise<void> {
  console.log(`\n== Realtime (${AZURE.realtime}), ${tools.length} tools, instructions ${instructions.length} chars`)
  const run = startLink()
  await until('connected', () => run.connected)

  console.log('\n1. Typed "what\'s the volume?" → a tool call with valid args → fake result → spoken answer')
  let turns = run.turns
  run.link.sayText("What's the volume?")
  await until('a get_volume call', () => run.calls.some((c) => c.name === 'get_volume'))
  const c1 = run.calls.find((c) => c.name === 'get_volume')!
  run.link.sendToolResults([{ id: c1.id, name: c1.name, response: { ok: true, level: 40, muted: false } }])
  turns = run.turns
  console.log(`   answer: "${await reply(run, turns)}" (${(run.audioBytes / 48000).toFixed(1)} s of audio so far)`)
  console.log(`   ${usageLine()}`)
  const spoken = Buffer.concat(run.audio) // Orbi's own voice, reused below as "the user talking"

  console.log('\n2. A screenshot tool result with an image attached (a solid red picture)')
  const before = run.calls.length
  run.link.sayText('Take a screenshot of my screen and tell me which colour fills it. One sentence.')
  await until('a take_screenshot call', () => run.calls.slice(before).some((c) => c.name === 'take_screenshot'))
  const c2 = run.calls.slice(before).find((c) => c.name === 'take_screenshot')!
  turns = run.turns
  run.link.sendToolResults([
    { id: c2.id, name: c2.name, response: { ok: true, note: 'Screenshot attached.' }, parts: [{ inlineData: { mimeType: 'image/png', data: png(64, 64, [220, 0, 0]).toString('base64') } }] }
  ])
  console.log(`   answer: "${await reply(run, turns)}"`)
  console.log(`   ${usageLine()}`)

  console.log('\n3. Drop the connection WHILE a tool runs; the result is sent after; the new session must answer it')
  const before3 = run.calls.length
  run.link.sayText('What time is it?')
  await until('a get_current_time call', () => run.calls.slice(before3).some((c) => c.name === 'get_current_time'))
  const c3 = run.calls.slice(before3).find((c) => c.name === 'get_current_time')!
  run.link.simulateDrop()
  run.link.sendToolResults([{ id: c3.id, name: c3.name, response: { ok: true, time: '14:05', date: 'Sunday 20 December 2026' } }])
  turns = run.turns
  await until('reconnected', () => run.reconnects.length > 0)
  console.log(`   answer: "${await reply(run, turns)}"`)
  const extra = run.calls.slice(before3).filter((c) => c.name === 'get_current_time').length
  console.log(`   get_current_time was called ${extra} time(s) in total (must be 1)`)
  console.log(`   ${usageLine()}`)

  console.log('\n4. A background tool (create_document): "started" at once, the result later as a note')
  const before4 = run.calls.length
  turns = run.turns
  run.link.sayText('Make a short Word document about green tea.')
  await until('a create_document call', () => run.calls.slice(before4).some((c) => c.name === 'create_document'))
  const c4 = run.calls.slice(before4).find((c) => c.name === 'create_document')!
  console.log(`   right away: "${await reply(run, turns)}"`)
  turns = run.turns
  run.link.sendToolResults([{ id: c4.id, name: c4.name, response: { ok: true, file: 'C:/Users/me/Documents/Green tea.docx' }, whenIdle: true }])
  console.log(`   when done: "${await reply(run, turns)}"`)
  console.log(`   ${usageLine()}`)

  console.log('\n5. The mic path: Orbi\'s own recorded answer, at 16 kHz, streamed in 20 ms chunks as if spoken')
  const voice = at16k(spoken)
  const heardBefore = run.heard.length
  turns = run.turns
  for (let i = 0; i + 640 <= voice.length; i += 640) {
    run.link.sendAudio(new Uint8Array(voice.subarray(i, i + 640)))
    await sleep(20)
  }
  run.link.endAudio()
  await until('a transcript of the "user"', () => run.heard.length > heardBefore, 30_000)
  console.log(`   heard: "${run.heard.slice(heardBefore).join(' ')}"`)
  await until('a reply to it', () => run.turns > turns, 30_000).catch((e: Error) => console.log(`   ${e.message}`))
  await sleep(1500)
  console.log(`   ${usageLine()}`)
}

// 24 kHz → 16 kHz by picking samples, only for this test (the app never downsamples).
function at16k(pcm: Buffer): Buffer {
  const n = Math.floor(pcm.length / 2)
  const out = Buffer.alloc(Math.floor((n * 2) / 3) * 2)
  for (let j = 0; j * 2 < out.length; j++) out.writeInt16LE(pcm.readInt16LE(Math.min(n - 1, Math.floor((j * 3) / 2)) * 2), j * 2)
  return out
}

// Every text call's token usage, read from the Responses API's answers.
const textUsage = { calls: 0, input: 0, output: 0 }
const realFetch = globalThis.fetch
globalThis.fetch = async (...args: Parameters<typeof fetch>) => {
  const r = await realFetch(...args)
  const u = ((await r.clone().json().catch(() => ({}))) as { usage?: { input_tokens?: number; output_tokens?: number } }).usage
  textUsage.calls++
  textUsage.input += u?.input_tokens ?? 0
  textUsage.output += u?.output_tokens ?? 0
  return r
}

async function textJobs(): Promise<void> {
  console.log(`\n== Text jobs (${AZURE.text})`)
  const t0 = Date.now()
  const found = await searchWeb('Weather in Delhi today', 2)
  console.log(`web_search (${Date.now() - t0} ms): "${found.answer}"\n   sources: ${found.sources.map((s) => s.url).join(', ')}`)
  console.log(`research plan: ${JSON.stringify(await plan('budget phones in India', 'two searches only'))}`)
  const doc = await draftDocument({ topic: 'green tea', slides: true, count: 2 })
  console.log(`writer (2 slides): "${doc.title}", ${doc.sections.length} sections: ${doc.sections.map((s) => s.heading).join(' | ')}`)
  console.log(`screen watch, red picture, "the screen is red": ${JSON.stringify(await azureJudge(png(64, 64, [220, 0, 0]), 'the screen is red'))}`)
  console.log(`screen watch, red picture, "a download says Done": ${JSON.stringify(await azureJudge(png(64, 64, [220, 0, 0]), 'a download says Done'))}`)
  const pdf = Buffer.from(
    '%PDF-1.4\n1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj\n2 0 obj<</Type/Pages/Kids[3 0 R]/Count 1>>endobj\n' +
      '3 0 obj<</Type/Page/Parent 2 0 R/MediaBox[0 0 300 100]/Contents 4 0 R/Resources<</Font<</F1 5 0 R>>>>>>endobj\n' +
      '4 0 obj<</Length 44>>stream\nBT /F1 18 Tf 20 50 Td (Invoice total 4242) Tj ET\nendstream endobj\n' +
      '5 0 obj<</Type/Font/Subtype/Type1/BaseFont/Helvetica>>endobj\ntrailer<</Root 1 0 R>>\n%%EOF'
  )
  const read = await azureAsk({ prompt: 'What is the invoice total?', instructions: 'You read documents for a voice assistant. Answer concisely.', files: [{ mimeType: 'application/pdf', data: pdf.toString('base64') }] })
  console.log(`read_document (PDF): "${read.text}" (tokens in ${read.usage.input}, out ${read.usage.output})`)
  console.log(`memory summary: ${JSON.stringify(await summarise('You: my name is Sam and I like jazz\nOrbi: Nice to meet you, Sam.', 'Sam'))}`)
  console.log(`text jobs: ${textUsage.calls} calls, tokens in ${textUsage.input}, out ${textUsage.output}`)
}

try {
  if (process.argv.includes('--text-only')) await textJobs()
  else {
    await realtime()
    if (!process.argv.includes('--voice-only')) await textJobs()
  }
  console.log(`\nRealtime ${usageLine()}`)
  process.exit(0)
} catch (err) {
  console.error(`\nFAILED: ${err instanceof Error ? err.message : String(err)}`)
  console.log(`Realtime ${usageLine()}`)
  process.exit(1)
}
