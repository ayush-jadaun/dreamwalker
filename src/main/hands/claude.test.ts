// hands/claude.ts: finding the project the user named, and Claude's permission requests in plain words.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describeClaudeTool, findProject } from './claude.ts'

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
