import { test } from 'node:test'
import assert from 'node:assert/strict'
import { blockedClick, blockedType, browserAgentTools, pageForModel, type Step } from './browserAgent.ts'
import { TaskManager } from '../tasks/tasks.ts'

test('never presses pay or types secrets', () => {
  assert.ok(blockedClick({ id: 1, type: 'button', name: 'Proceed to Pay ₹649' }))
  assert.ok(blockedClick({ id: 1, type: 'button', name: 'Place order' }))
  assert.equal(blockedClick({ id: 1, type: 'button', name: 'Select seats' }), null)
  assert.ok(blockedType({ id: 2, type: 'textbox', name: 'Card number' }))
  assert.ok(blockedType({ id: 2, type: 'textbox', name: 'Enter OTP' }))
  assert.ok(blockedType({ id: 2, type: 'textbox', name: 'x', password: true }))
  assert.equal(blockedType({ id: 2, type: 'textbox', name: 'Passenger name' }), null)
})

test('the page for the model: pop-up first, then on screen, then offscreen', () => {
  const text = pageForModel({
    url: 'https://x.in',
    title: 'Buses',
    popup: 'Boarding points',
    view: 'NueGo 23:55',
    elements: [
      { id: 1, type: 'button', name: 'far', offscreen: true },
      { id: 2, type: 'button', name: 'near' },
      { id: 3, type: 'radio', name: 'ISBT Agra', inPopup: true }
    ]
  })
  assert.match(text, /POP-UP OPEN: Boarding points/)
  assert.ok(text.indexOf('[3]') < text.indexOf('[2]') && text.indexOf('[2]') < text.indexOf('[1]'))
})

test('runs the job step by step and stops at the pay button', async () => {
  const calls: string[] = []
  const page = (els: { id: number; type: string; name: string }[]) => ({ ok: true, tab: 7, url: 'https://bus.in', title: 'Bus', view: '', elements: els })
  const pages = [page([]), page([{ id: 1, type: 'button', name: 'NueGo 23:55 → 05:40' }]), page([{ id: 4, type: 'button', name: 'Proceed to Pay' }])]
  const link = {
    browsers: () => ['chrome'],
    request: async (op: string, args: Record<string, unknown>) => {
      calls.push(`${op}${args.el ? ` ${String(args.el)}` : ''}${args.url ? ` ${String(args.url)}` : ''}`)
      return op === 'read' ? pages.shift() ?? page([]) : { ok: true, tab: 7 }
    }
  }
  const steps: Step[] = [
    { thought: 'open', action: 'open', element: null, text: 'https://bus.in', enter: null },
    { thought: 'pick', action: 'click', element: 1, text: null, enter: null },
    { thought: 'pay', action: 'click', element: 4, text: null, enter: null }
  ]
  let finished: { status: string; lastLine: string } | null = null
  const tasks = new TaskManager({ start: () => { throw new Error('no') }, onChange: () => {}, onFinished: (t) => (finished = t) })
  const [tool] = browserAgentTools({ tasks: () => tasks, link: () => link as never, notify: () => {}, decide: async () => steps.shift()! })
  const r = (await tool.run({ goal: 'book a bus' }, {} as never)) as { ok: boolean }
  assert.equal(r.ok, true)
  for (let i = 0; i < 50 && !finished; i++) await new Promise((res) => setTimeout(res, 20))
  assert.equal(finished!.status, 'done')
  assert.match(finished!.lastLine, /^Result: "Proceed to Pay" pays/)
  assert.deepEqual(calls, ['read', 'open https://bus.in', 'read', 'click 1', 'read']) // never clicked 4
})
