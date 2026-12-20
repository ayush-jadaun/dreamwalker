import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it } from 'node:test'
import { FactStore, searchSessions } from './remember.ts'

const dir = (): string => mkdtempSync(join(tmpdir(), 'dw-mem-'))

describe('FactStore', () => {
  it('adds (no duplicates), forgets by id or words, restores, and survives a reload', () => {
    const file = join(dir(), 'facts.json')
    const s = new FactStore(file)
    assert.equal(s.instruction(), '')
    const a = s.add('  Ayush prefers   short answers ')
    assert.equal(a.text, 'Ayush prefers short answers')
    assert.equal(s.add('ayush prefers short answers').id, a.id)
    const b = s.add('The Azure key rotates monthly')
    assert.match(s.instruction(), /\[2\] The Azure key rotates monthly/)
    assert.deepEqual(s.remove({ text: 'azure key' }).map((f) => f.id), [b.id])
    assert.deepEqual(s.remove({ text: 'xx' }), []) // too-short words never match everything
    s.restore([b])
    assert.equal(new FactStore(file).list().length, 2)
    assert.throws(() => s.add('   '))
  })
})

describe('searchSessions', () => {
  it('finds lines with every word, newest first, within the days asked', () => {
    const d = dir()
    const now = Date.now()
    const old = now - 10 * 86_400_000
    writeFileSync(join(d, '2026-12-01T10-00-00.json'), JSON.stringify({ events: [
      { id: 's1', kind: 'you', via: 'voice', text: 'Message Disha about the staging build', at: old }
    ] }))
    writeFileSync(join(d, '2026-12-19T10-00-00.json'), JSON.stringify({ events: [
      { id: 's1', kind: 'you', via: 'voice', text: 'What did Disha say?', at: now - 1000 },
      { id: 's2', kind: 'agent', text: 'Disha asked about the staging build.', at: now }
    ] }))
    const all = searchSessions(d, 'disha staging')
    assert.deepEqual(all.map((h) => h.who), ['Orbi', 'User'])
    assert.equal(all[0].text, 'Disha asked about the staging build.')
    assert.equal(searchSessions(d, 'disha staging', { days: 3 }).length, 1)
    assert.deepEqual(searchSessions(d, '  '), [])
    assert.deepEqual(searchSessions(join(d, 'missing'), 'disha'), [])
  })
})
