// hands/claude.ts: finding the project the user named, and Claude's permission requests in plain words.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describeClaudeTool, findProject, matchAnswers, ruleKey } from './claude.ts'

const root = mkdtempSync(join(tmpdir(), 'dw-claude-'))
const dirs = ['dreamwalker', 'flabs-backend', 'flabs-frontend', 'pharos'].map((n) => join(root, n))
dirs.forEach((d) => mkdirSync(d))
const known = [...dirs, join(root, 'deleted-project')] // a folder that no longer exists is skipped

test('finds a project by its folder name, roughly', () => {
  assert.equal(findProject('dreamwalker', known), dirs[0])
  assert.equal(findProject('Dream Walker', known), dirs[0])
  assert.equal(findProject('flabs backend', known), dirs[1])
  assert.equal(findProject('pharos', known), dirs[3])
})

test('asks when the name fits several projects, and refuses unknown or deleted ones', () => {
  assert.throws(() => findProject('flabs', known), /could be: .*flabs-backend.*flabs-frontend/)
  assert.throws(() => findProject('deleted-project', known), /No Claude Code project/)
  assert.throws(() => findProject('', known), /Which project/)
})

test('takes a full path, if it exists', () => {
  assert.equal(findProject(dirs[2], []), dirs[2])
  assert.throws(() => findProject(join(root, 'nope'), []), /There is no folder/)
})

test("Claude's permission requests read as plain words", () => {
  assert.match(describeClaudeTool('Bash', { command: 'npm test' }), /run a command:\s+npm test/)
  assert.equal(describeClaudeTool('Edit', { file_path: 'src/a.ts' }), 'edit src/a.ts')
  assert.equal(describeClaudeTool('Write', { file_path: 'b.md' }), 'write b.md')
  assert.match(describeClaudeTool('mcp__x__y', { a: 1 }), /use mcp__x__y \{"a":1\}/)
})

test("the user's spoken answer picks Claude's option, or is passed as free text", () => {
  const qs = [{ question: 'Which database?', options: [{ label: 'Postgres' }, { label: 'SQLite' }, { label: 'MongoDB' }] }]
  assert.deepEqual(matchAnswers(qs, 'use sqlite please'), { 'Which database?': 'SQLite' })
  assert.deepEqual(matchAnswers(qs, 'the second one'), { 'Which database?': 'SQLite' })
  assert.deepEqual(matchAnswers(qs, '3'), { 'Which database?': 'MongoDB' })
  assert.deepEqual(matchAnswers(qs, 'postgress'), { 'Which database?': 'Postgres' }) // a speech-to-text slip
  assert.deepEqual(matchAnswers(qs, 'none, just keep JSON files'), { 'Which database?': 'none, just keep JSON files' })
  const multi = [{ question: 'Which checks?', multiSelect: true, options: [{ label: 'lint' }, { label: 'tests' }, { label: 'build' }] }]
  assert.deepEqual(matchAnswers(multi, 'tests and build'), { 'Which checks?': 'tests, build' })
})

test('"always allow" rules compare by what they allow', () => {
  const a = ruleKey([{ type: 'addRules', behavior: 'allow', destination: 'localSettings', rules: [{ toolName: 'Bash', ruleContent: 'npm test:*' }] }])
  assert.equal(a, 'Bash(npm test:*)')
  assert.equal(ruleKey([{ type: 'addRules', behavior: 'deny', destination: 'localSettings', rules: [{ toolName: 'Bash' }] }]), '')
  assert.equal(ruleKey(undefined), '')
})

test('two used projects with the same name: the one Claude worked in last wins', () => {
  const root = mkdtempSync(join(tmpdir(), 'dw-tie-'))
  const d = join(root, 'D', 'fitrack')
  const e = join(root, 'E', 'fitrack')
  mkdirSync(d, { recursive: true })
  mkdirSync(e, { recursive: true })
  assert.equal(findProject('fitrack', [d, e], () => [], (p) => (p === d ? 2000 : 1000)), d)
  assert.throws(() => findProject('fitrack', [d, e], () => [], () => 0), /could be/) // no history: ask
})
