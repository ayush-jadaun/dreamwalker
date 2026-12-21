// CLAUDE CODE: Orbi hands a coding job to the user's own Claude Code ("open Claude in dreamwalker and ask it
// to add caution mode for phone commands"). Same Claude Code as the terminal (the Agent SDK runs it with the
// user's login, settings and CLAUDE.md), but without a window: Orbi reads every message, and every
// permission Claude asks for goes through Orbi's own confirmation (the laptop dialog, the phone when the
// command came from the phone, or a spoken yes/no). No answer = no.
//
// One Claude Code process per project stays open between messages (like a terminal left open), so the next
// message starts at once instead of booting the CLI again; it closes after 15 idle minutes. Each piece of
// work is a background task (listed, "stop Claude" interrupts it like Esc). Claude's multiple-choice
// questions and plans come to the user through Orbi (deps.notify) and are answered with claude_code.

import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { homedir } from 'node:os'
import { basename, isAbsolute, resolve } from 'node:path'
import type { CanUseTool, PermissionMode, PermissionResult, PermissionUpdate, Query, SDKMessage, SDKSessionInfo, SDKUserMessage } from '@anthropic-ai/claude-agent-sdk'
import { inProcessJob, type JobContext } from '../agent/job.ts'
import type { TaskManager } from '../tasks/tasks.ts'
import { matchScore } from './fuzzy.ts'
import type { Tool, ToolResult } from './tool.ts'

export interface ClaudeDeps {
  tasks: () => TaskManager
  /** Ask the human (laptop dialog / phone / voice). `signal` withdraws the question (Claude moved on). */
  ask: (action: string, signal?: AbortSignal) => Promise<'yes' | 'no' | 'timeout'>
  /** Tell the user something unprompted, when there's a quiet moment (Claude asks a question, has a plan, hits a limit). */
  notify?: (note: string) => void
  /** A picture of the user's screen (JPEG), to show Claude ("look at this error"). */
  screenshot?: () => Promise<Buffer>
  sessionsFile: string // where each project's last session id is kept (JSON)
  /** A visible log for a project (the Terminal window's Claude tab), so the user can watch Claude work. */
  log?: (dir: string) => (text: string) => void
}

// ANSI colours for the Claude tab (it's an xterm).
const dim = (t: string): string => `\x1b[90m${t}\x1b[0m`
const cyan = (t: string): string => `\x1b[36m${t}\x1b[0m`
const amber = (t: string): string => `\x1b[33m${t}\x1b[0m`
const clip = (t: string, max: number): string => (t.length > max ? t.slice(0, max) + dim(` … (${t.length - max} more chars)`) : t)

const IDLE_CLOSE_MS = 15 * 60_000 // an open Claude process with nothing to do is closed after this
const MODES = ['default', 'acceptEdits', 'plan', 'auto'] as const // never bypassPermissions: Orbi doesn't switch checks off
type Mode = (typeof MODES)[number]

interface Todo {
  content: string
  status: string
  activeForm?: string
}

/** One of Claude's multiple-choice questions (AskUserQuestion). */
export interface ClaudeQuestion {
  question: string
  header?: string
  options?: { label: string; description?: string }[]
  multiSelect?: boolean
}

// What Claude is waiting on the user for, answered with claude_code {answer} / {approve}.
type Pending =
  | { kind: 'question'; questions: ClaudeQuestion[]; answer: (text: string) => void; cancel: () => void }
  | { kind: 'plan'; plan: string; approve: () => void; change: (text: string) => void; cancel: () => void }

interface Turn {
  j: JobContext
  sawRunning: boolean // 'idle' only ends a turn that was seen running (a stale idle from start-up doesn't)
  done: () => void
  fail: (err: Error) => void
}

interface Session {
  q: Query
  box: Inbox
  abort: AbortController
  state: 'starting' | 'idle' | 'running' | 'requires_action'
  sawState: boolean // this CLI reports session_state_changed (older ones don't: then a quiet moment after a result)
  turn?: Turn
  interrupted: boolean // an interrupt's error result is expected
  closing: boolean
  idleTimer?: ReturnType<typeof setTimeout>
  quiet?: ReturnType<typeof setTimeout>
  pending?: Pending
  // What it's doing, for "what's Claude doing?"
  tool?: string
  toolSince?: number
  lastText?: string
  summary?: string
  todos?: Todo[]
  compacting?: boolean
  context?: number // % of the context window used
  contextWarned?: number
  rateLimit?: string
  since: number // when the current turn started
}

interface ProjectState {
  sessionId?: string
  lastReply?: string
  taskId?: number // set while Claude is working on it
  sess?: Session // the open Claude process (warm between messages)
  listed?: SDKSessionInfo[] // the last /resume list shown, so "resume 2" means what the user saw
  model?: string
  effort?: string
  mode?: Mode
  turns: { uuid: string; text: string; at: number }[] // our messages this session, for undo (rewindFiles)
  always: Set<string> // permission rules the user said "always allow" to (applied, and saved by Claude, on next use)
  lastAsk?: { what: string; suggestions: PermissionUpdate[] } // the last permission question, for "always allow that"
}

type Inbox = ReturnType<typeof inbox>

/** Messages for Claude as a stream that stays open until close(). */
export function inbox(): {
  stream: AsyncIterable<SDKUserMessage>
  push(content: string | Exclude<SDKUserMessage['message']['content'], string>, priority: 'next' | 'now', uuid?: string): void
  close(): void
} {
  const queue: SDKUserMessage[] = []
  let wake: (() => void) | null = null
  let closed = false
  const poke = (): void => {
    wake?.()
    wake = null
  }
  return {
    stream: {
      async *[Symbol.asyncIterator]() {
        for (;;) {
          while (queue.length) yield queue.shift()!
          if (closed) return
          await new Promise<void>((r) => (wake = r))
        }
      }
    },
    push(content, priority, uuid) {
      if (closed) throw new Error('This Claude session has ended.')
      queue.push({ type: 'user', message: { role: 'user', content }, parent_tool_use_id: null, priority, ...(uuid ? { uuid: uuid as `${string}-${string}-${string}-${string}-${string}` } : {}) })
      poke()
    },
    close() {
      closed = true
      poke()
    }
  }
}

const oneLine = (s: string, max = 160): string => s.replace(/\s+/g, ' ').trim().slice(0, max)

/** The folders the user has used Claude Code in (Claude Code keeps them in ~/.claude.json). */
export function knownProjects(file = resolve(homedir(), '.claude.json')): string[] {
  try {
    const j = JSON.parse(readFileSync(file, 'utf8')) as { projects?: Record<string, unknown> }
    const seen = new Set<string>()
    return Object.keys(j.projects ?? {})
      .map((p) => resolve(p))
      .filter((p) => {
        const k = p.toLowerCase()
        if (seen.has(k)) return false
        seen.add(k)
        return true
      })
  } catch {
    return []
  }
}

// Where to look for a project folder that Claude Code hasn't been used in yet: the drives and the usual places.
export function searchRoots(): string[] {
  const home = homedir()
  return [home, resolve(home, 'Desktop'), resolve(home, 'Documents'), resolve(home, 'Downloads'), 'C:\\Projects', 'D:\\', 'E:\\'].filter((p) => existsSync(p))
}

const SKIP = /^(node_modules|\.|\$|AppData|Windows|Program Files|ProgramData|System Volume Information)/i

/** Folders up to `depth` levels below each root (no hidden, system or dependency folders). */
export function foldersUnder(roots: string[], depth = 2): string[] {
  const out: string[] = []
  const walk = (dir: string, left: number): void => {
    let names: string[] = []
    try {
      names = readdirSync(dir, { withFileTypes: true }).filter((d) => d.isDirectory() && !SKIP.test(d.name)).map((d) => d.name)
    } catch {
      return
    }
    for (const n of names) {
      const p = resolve(dir, n)
      out.push(p)
      if (left > 1 && out.length < 5000) walk(p, left - 1)
    }
  }
  for (const r of roots) walk(r, depth)
  return out
}

/** "dreamwalker", "fit track", "hackathons dreamwalker", "e/hackathons/dreamwalker" or a full path → an existing
 *  folder. Folders used with Claude Code before win; then the drives and usual places are searched. Throws with
 *  the closest names if unsure. Spoken names arrive garbled ("haathon", "fit track"), so matching is fuzzy. */
/** When Claude Code last worked in a folder (its newest transcript in ~/.claude/projects), 0 if never. */
export function claudeLastUsed(dir: string): number {
  const folder = resolve(homedir(), '.claude', 'projects', resolve(dir).replace(/[^A-Za-z0-9]/g, '-'))
  let newest = 0
  try {
    for (const f of readdirSync(folder)) newest = Math.max(newest, statSync(resolve(folder, f)).mtimeMs)
  } catch {
    /* never used */
  }
  return newest
}

export function findProject(query: string, known: string[] = knownProjects(), extra: () => string[] = () => foldersUnder(searchRoots()), lastUsed: (dir: string) => number = claudeLastUsed): string {
  let q = query.trim().replace(/^["']|["']$/g, '')
  if (!q) throw new Error('Which project? Give its folder name or full path.')
  q = q.replace(/^([a-z])[:]?[\\/]/i, (_m, d: string) => `${d.toUpperCase()}:/`) // "e/hackathons" → "E:/hackathons"
  if (isAbsolute(q)) {
    if (existsSync(q) && statSync(q).isDirectory()) return resolve(q)
    throw new Error(`There is no folder ${q}.`)
  }
  const words = q.replace(/[\\/]+/g, ' ')
  // strict (the drive search): the folder name must be most of what was said, or "projects" matches "deleted-project".
  const compact = words.replace(/[^\p{L}\p{N}]/gu, '').length
  const exact = new Set([words.toLowerCase(), words.toLowerCase().split(/\s+/).pop() ?? '', words.toLowerCase().replace(/\s+/g, '')]) // "dreamwalker" beats "dreamwalker-azure"
  const rank = (paths: string[], strict = false, min = 75): string[] => {
    const scored = paths
      .filter((p) => !strict || (/\s/.test(words) ? `${basename(resolve(p, '..'))}${basename(p)}` : basename(p)).replace(/[^\p{L}\p{N}]/gu, '').length >= compact * 0.6)
      .map((p) => {
        const name = basename(p)
        const withParent = `${basename(resolve(p, '..'))} ${name}`
        return { p, score: Math.max(matchScore(name, words), matchScore(name, words.replace(/\s+/g, '')), /\s/.test(words) ? matchScore(withParent, words) : 0) + (exact.has(name.toLowerCase()) ? 1 : 0) }
      })
      .filter((x) => x.score >= min)
      .sort((a, b) => b.score - a.score)
    if (scored.length === 0) return []
    if (scored.length === 1 || scored[0].score > scored[1].score) return [scored[0].p] // one clear winner
    return scored.filter((x) => x.score === scored[0].score).map((x) => x.p)
  }
  // Folders already used with Claude are few and trusted: a looser match is enough ("fittraxk" missed D:\fitrack
  // at 75 and asked "E:\Web dev\fitrack or D:\fitrack?", 2026-12-21). On a tie elsewhere, the one used before wins.
  const used = known.filter((p) => existsSync(p))
  let found = rank(used, false, 65)
  if (found.length === 0) found = rank(extra(), true)
  if (found.length > 1) {
    const before = found.filter((f) => used.some((u) => resolve(u).toLowerCase() === resolve(f).toLowerCase()))
    if (before.length === 1) found = before
    // Still a tie (both used, "fitrack" on D: and E:): the one Claude worked in most recently. Orbi asked
    // "E or D?" on every fitrack message (2026-12-21).
    if (found.length > 1) {
      const recent = found.map((p) => ({ p, at: lastUsed(p) })).sort((a, b) => b.at - a.at)
      if (recent[0].at > 0 && recent[0].at > recent[1].at) found = [recent[0].p]
    }
  }
  if (found.length === 1) return found[0]
  if (found.length === 0) throw new Error(`No Claude Code project or folder matches "${q}". Give the full folder path instead.`)
  throw new Error(`"${q}" could be: ${found.slice(0, 5).join(', ')}. Ask the user which one.`)
}

/** Claude's permission request in plain words, for the confirmation dialog. */
export function describeClaudeTool(tool: string, input: Record<string, unknown>): string {
  const s = (k: string): string => (typeof input[k] === 'string' ? (input[k] as string) : '')
  switch (tool) {
    case 'Bash':
    case 'PowerShell':
      return `run a command:\n\n    ${s('command').slice(0, 400)}`
    case 'Edit':
    case 'MultiEdit':
      return `edit ${s('file_path')}`
    case 'Write':
      return `write ${s('file_path')}`
    case 'NotebookEdit':
      return `edit the notebook ${s('notebook_path')}`
    case 'WebFetch':
      return `open the web page ${s('url')}`
    case 'WebSearch':
      return `search the web for "${s('query')}"`
    default:
      return `use ${tool} ${oneLine(JSON.stringify(input), 200)}`
  }
}

/** The user's spoken answer → AskUserQuestion's `answers` ({question: label}). Each question takes the option
 *  named in the answer ("the second one", "postgres"); several for a multi-select; otherwise the answer itself
 *  (Claude Code accepts free text, like its "Other" choice). */
export function matchAnswers(questions: ClaudeQuestion[], answer: string): Record<string, string> {
  const ORD = ['first', 'second', 'third', 'fourth', 'fifth']
  const text = answer.trim()
  const lower = text.toLowerCase()
  const out: Record<string, string> = {}
  for (const q of questions) {
    const opts = q.options ?? []
    const named = opts.filter((o) => new RegExp(`(^|[^\\p{L}\\p{N}])${o.label.toLowerCase().replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}($|[^\\p{L}\\p{N}])`, 'u').test(lower))
    let picked = named
    if (!picked.length) {
      const n = /^\s*(?:option\s*)?(\d)\s*$/i.exec(text)?.[1] ?? String(ORD.findIndex((w) => new RegExp(`\\b${w}\\b`).test(lower)) + 1)
      const o = opts[Number(n) - 1]
      if (o) picked = [o]
    }
    if (!picked.length) {
      const best = opts.map((o) => ({ o, score: matchScore(o.label, text) })).sort((a, b) => b.score - a.score)[0]
      if (best && best.score >= 80) picked = [best.o]
    }
    out[q.question] = picked.length ? (q.multiSelect ? picked : picked.slice(0, 1)).map((o) => o.label).join(', ') : text
  }
  return out
}

/** A permission request's "always allow" rules as one comparable key ('' = nothing to remember). */
export function ruleKey(suggestions: PermissionUpdate[] | undefined): string {
  const rules = (suggestions ?? []).flatMap((u) => (u.type === 'addRules' && u.behavior === 'allow' ? u.rules.map((r) => `${r.toolName}(${r.ruleContent ?? ''})`) : []))
  return rules.sort().join(' ')
}

export function claudeTools(deps: ClaudeDeps): Tool[] {
  const state = new Map<string, ProjectState>() // by lower-cased folder
  const fresh = (sessionId?: string): ProjectState => ({ sessionId, turns: [], always: new Set() })
  try {
    const saved = JSON.parse(readFileSync(deps.sessionsFile, 'utf8')) as Record<string, string>
    for (const [dir, sessionId] of Object.entries(saved)) state.set(dir, fresh(sessionId))
  } catch {
    /* first run */
  }
  const save = (): void => {
    const out: Record<string, string> = {}
    for (const [dir, s] of state) if (s.sessionId) out[dir] = s.sessionId
    try {
      writeFileSync(deps.sessionsFile, JSON.stringify(out, null, 2))
    } catch (err) {
      console.error(`[claude] couldn't save sessions: ${err instanceof Error ? err.message : String(err)}`)
    }
  }
  const of = (dir: string): ProjectState => {
    const k = dir.toLowerCase()
    let s = state.get(k)
    if (!s) state.set(k, (s = fresh()))
    return s
  }
  const running = (s: ProjectState): boolean => s.taskId !== undefined && deps.tasks().get(s.taskId)?.status === 'running'
  const logOf = (dir: string): ((t: string) => void) => deps.log?.(dir) ?? ((): void => {})
  const notify = (note: string): void => deps.notify?.(note)
  // Closing Dreamwalker closes the Claude processes with it.
  process.once('exit', () => {
    for (const s of state.values()) s.sess?.abort.abort()
  })

  function endTurn(s: ProjectState, sess: Session, err?: Error): void {
    clearTimeout(sess.quiet)
    const t = sess.turn
    sess.turn = undefined
    sess.tool = undefined
    if (t) err ? t.fail(err) : t.done()
    if (!sess.pending) armIdleClose(s, sess)
  }

  function armIdleClose(s: ProjectState, sess: Session): void {
    clearTimeout(sess.idleTimer)
    sess.idleTimer = setTimeout(() => {
      if (!sess.turn && !sess.pending) closeSession(s)
    }, IDLE_CLOSE_MS)
  }

  function closeSession(s: ProjectState): void {
    const sess = s.sess
    if (!sess) return
    s.sess = undefined
    sess.closing = true
    clearTimeout(sess.idleTimer)
    sess.pending?.cancel()
    sess.box.close()
    try {
      sess.q.close()
    } catch {
      /* already gone */
    }
    setTimeout(() => sess.abort.abort(), 3000) // after an interrupt the CLI may stay up (seen 2026-12-21)
  }

  /** The project's open Claude process, started (or resumed) if there isn't one. */
  async function sessionFor(dir: string, s: ProjectState): Promise<Session> {
    if (s.sess && !s.sess.closing) return s.sess
    const { query } = await import('@anthropic-ai/claude-agent-sdk') // ESM, loaded on first use
    if (s.sess && !s.sess.closing) return s.sess // started while we awaited
    const name = basename(dir)
    const write = logOf(dir)
    const box = inbox()
    const abort = new AbortController()
    let sess!: Session // assigned just below, before Claude can call canUseTool

    const canUseTool: CanUseTool = async (tool, input, opts): Promise<PermissionResult> => {
      // Claude's multiple-choice questions: the user answers through Orbi.
      if (tool === 'AskUserQuestion') {
        const questions = (Array.isArray(input.questions) ? input.questions : []) as ClaudeQuestion[]
        return await new Promise<PermissionResult>((done) => {
          const cancel = (): void => done({ behavior: 'deny', message: 'The question was withdrawn (stopped).' })
          sess.pending = { kind: 'question', questions, answer: (text) => done({ behavior: 'allow', updatedInput: { ...input, answers: matchAnswers(questions, text) } }), cancel }
          opts.signal.addEventListener('abort', cancel, { once: true })
          const said = questions.map((q) => `${q.question}${q.options?.length ? ` (options: ${q.options.map((o) => o.label).join(' / ')}${q.multiSelect ? '; several allowed' : ''})` : ''}`).join(' | ')
          write(amber(`? Claude asks: ${said}`) + '\n')
          sess.turn?.j.say(`Waiting for your answer: ${oneLine(said, 200)}`)
          notify(`Claude Code in ${name} is asking: ${oneLine(said, 600)}. Ask the user, then pass their answer with claude_code {project: "${name}", answer: "<their words>"}.`)
        }).finally(() => (sess.pending = undefined))
      }
      // Plan mode: Claude has a plan and waits for the go-ahead.
      if (tool === 'ExitPlanMode') {
        const plan = typeof input.plan === 'string' ? input.plan : ''
        return await new Promise<PermissionResult>((done) => {
          const cancel = (): void => done({ behavior: 'deny', message: 'Stopped by the user.' })
          sess.pending = {
            kind: 'plan',
            plan,
            approve: () => done({ behavior: 'allow', updatedInput: input }),
            change: (text) => done({ behavior: 'deny', message: `The user wants changes to the plan: ${text}\nRevise the plan and present it again.` }),
            cancel
          }
          opts.signal.addEventListener('abort', cancel, { once: true })
          write(amber('? Claude has a plan and waits for your OK:') + `\n${plan.trim()}\n`)
          sess.turn?.j.say('Waiting for your OK on its plan')
          notify(
            `Claude Code in ${name} has a plan and waits for the user's OK before it starts. The plan: "${oneLine(plan, 1500)}". ` +
              `Tell the user the gist in one or two sentences (it's on screen in the Claude tab), then call claude_code {project: "${name}", approve: true}, or {answer: "<the changes they want>"}.`
          )
        }).finally(() => (sess.pending = undefined))
      }
      const what = describeClaudeTool(tool, input)
      const suggestions = opts.suggestions ?? []
      const key = opts.suppressAlwaysAllowRule ? '' : ruleKey(suggestions)
      // "Always allow that": allowed without asking, and Claude saves the rule in its own settings.
      if (key && s.always.has(key)) {
        write(dim(`✓ ${oneLine(what, 120)} (always allowed)`) + '\n')
        return { behavior: 'allow', updatedInput: input, updatedPermissions: suggestions, decisionClassification: 'user_permanent' }
      }
      s.lastAsk = key ? { what, suggestions } : undefined
      sess.turn?.j.say(`Waiting for your OK: ${oneLine(what, 120)}`)
      write(amber(`? Waiting for your OK to ${what}`) + '\n')
      const why = opts.description ?? (typeof input.description === 'string' ? input.description : '')
      const answer = await deps.ask(`Claude Code (${name}) wants to ${what}${why ? `\n\n(${oneLine(why, 200)})` : ''}`, opts.signal)
      sess.turn?.j.say(answer === 'yes' ? `Allowed: ${tool}` : `Not allowed: ${tool}`)
      write((answer === 'yes' ? dim('  allowed') : amber(answer === 'no' ? '  denied (Claude stops and waits)' : '  no answer (denied)')) + '\n')
      if (answer === 'yes') return { behavior: 'allow', updatedInput: input, decisionClassification: 'user_temporary' }
      // A clear no stops Claude, like "No" in the terminal: it waits for what to do instead. No answer = the user
      // is away: Claude may go on without it.
      if (answer === 'no') {
        sess.interrupted = true // its error result is expected: the turn ends as "stopped", not "failed"
        s.lastReply = `(Stopped: you said no to ${oneLine(what, 120)}. Claude waits for what to do instead.)`
        sess.turn?.j.say(`Claude: ${s.lastReply}`)
        return { behavior: 'deny', message: 'The user said no.', interrupt: true, decisionClassification: 'user_reject' }
      }
      return { behavior: 'deny', message: "The user didn't answer (probably away). Don't try this again; carry on without it if you can, or stop and say what you need." }
    }

    const q = query({
      prompt: box.stream,
      options: {
        cwd: dir,
        resume: s.sessionId,
        model: s.model,
        ...(s.mode ? { permissionMode: s.mode as PermissionMode } : {}), // otherwise the user's own defaultMode
        abortController: abort,
        canUseTool,
        enableFileCheckpointing: true, // "undo what Claude did"
        agentProgressSummaries: true, // a line on what each subagent is doing
        env: { ...process.env, CLAUDE_CODE_EMIT_SESSION_STATE_EVENTS: '1', CLAUDE_CODE_EMIT_TOOL_USE_SUMMARIES: '1' },
        settingSources: ['user', 'project', 'local'] // the same Claude Code as the terminal: settings, CLAUDE.md
      }
    })
    sess = { q, box, abort, state: 'starting', sawState: false, interrupted: false, closing: false, since: Date.now() }
    s.sess = sess
    s.turns = []
    if (s.effort) q.applyFlagSettings({ effortLevel: s.effort as 'low' }).catch(() => undefined)
    armIdleClose(s, sess)
    void pump(dir, s, sess)
    return sess
  }

  async function pump(dir: string, s: ProjectState, sess: Session): Promise<void> {
    const write = logOf(dir)
    const name = basename(dir)
    try {
      for await (const m of sess.q as AsyncIterable<SDKMessage>) {
        clearTimeout(sess.quiet)
        const j = sess.turn?.j
        if ('session_id' in m && typeof m.session_id === 'string' && m.session_id && m.session_id !== s.sessionId) {
          s.sessionId = m.session_id
          save()
        }
        if (m.type === 'system') {
          if (m.subtype === 'session_state_changed') {
            sess.sawState = true
            sess.state = m.state
            if (m.state === 'running') {
              clearTimeout(sess.idleTimer)
              if (sess.turn) sess.turn.sawRunning = true
            }
            if (m.state === 'idle' && sess.turn?.sawRunning) endTurn(s, sess)
          } else if (m.subtype === 'status') {
            if (m.permissionMode && (MODES as readonly string[]).includes(m.permissionMode)) s.mode = m.permissionMode as Mode
            const compacting = m.status === 'compacting'
            if (compacting !== !!sess.compacting) {
              sess.compacting = compacting
              write(dim(compacting ? '── compacting the conversation… ──' : '── compacted ──') + '\n')
              j?.say(compacting ? 'Compacting the conversation' : 'Compacted')
            }
          } else if (m.subtype === 'task_progress' && m.summary) {
            sess.summary = `(subagent) ${m.summary}`
            j?.say(sess.summary)
          }
        } else if (m.type === 'tool_progress') {
          if (m.parent_tool_use_id === null) {
            sess.tool = m.tool_name
            sess.toolSince = Date.now() - m.elapsed_time_seconds * 1000
          }
        } else if (m.type === 'tool_use_summary') {
          sess.summary = m.summary
          j?.say(m.summary)
          write(dim(`  ↳ ${m.summary}`) + '\n')
        } else if (m.type === 'rate_limit_event') {
          const r = m.rate_limit_info
          const was = sess.rateLimit
          sess.rateLimit =
            r.status === 'allowed'
              ? undefined
              : `${r.status === 'rejected' ? 'hit' : 'close to'} the ${r.rateLimitType?.replace(/_/g, ' ') ?? 'usage'} limit${r.resetsAt ? `, resets ${new Date(r.resetsAt * 1000).toLocaleString('en-GB', { weekday: 'short', hour: '2-digit', minute: '2-digit' })}` : ''}`
          if (sess.rateLimit && sess.rateLimit !== was) {
            write(amber(`! Claude is ${sess.rateLimit}`) + '\n')
            notify(`Claude Code (${name}) is ${sess.rateLimit}. Tell the user in one sentence.`)
          }
        } else if (m.type === 'assistant' && m.parent_tool_use_id === null) {
          for (const block of m.message.content) {
            if (block.type === 'text' && block.text.trim()) {
              sess.lastText = oneLine(block.text, 400)
              j?.say(oneLine(block.text))
              write(`\n${block.text.trim()}\n`)
            } else if (block.type === 'tool_use') {
              const input = (block.input ?? {}) as Record<string, unknown>
              sess.tool = `${block.name} ${oneLine(JSON.stringify(input), 80)}`
              sess.toolSince = Date.now()
              if (block.name === 'TodoWrite' && Array.isArray(input.todos)) sess.todos = input.todos as Todo[]
              j?.say(`${block.name} ${oneLine(JSON.stringify(input), 100)}`)
              write(cyan(`● ${block.name}`) + ' ' + dim(clip(oneLine(JSON.stringify(input), 2000), 400)) + '\n')
            }
          }
        } else if (m.type === 'user' && m.parent_tool_use_id === null && Array.isArray(m.message.content)) {
          for (const block of m.message.content) {
            if (typeof block !== 'object' || block.type !== 'tool_result') continue
            const text = typeof block.content === 'string' ? block.content : Array.isArray(block.content) ? block.content.map((c) => (c.type === 'text' ? c.text : '')).join('\n') : ''
            if (text.trim()) write(dim(clip(text.trim().split('\n').slice(0, 12).map((l) => '  │ ' + l).join('\n'), 1500)) + '\n')
          }
          sess.tool = undefined
        } else if (m.type === 'result') {
          write(dim(`── ${m.subtype === 'success' ? 'done' : m.subtype} ──`) + '\n')
          void checkContext(sess, name)
          if (m.subtype === 'success' && !m.is_error) {
            s.lastReply = m.result
            j?.say(`Claude: ${oneLine(m.result, 1500)}`)
            if (!sess.sawState) sess.quiet = setTimeout(() => endTurn(s, sess), 4000)
          } else if (sess.interrupted) {
            sess.interrupted = false
            write(dim('(interrupted)') + '\n') // the session goes on with the next message
            if (!sess.sawState) sess.quiet = setTimeout(() => endTurn(s, sess), 4000)
          } else {
            const why = 'errors' in m && m.errors.length ? m.errors.join('; ') : m.subtype
            s.lastReply = `(failed: ${why})`
            endTurn(s, sess, new Error(`Claude Code stopped: ${oneLine(why, 200)}`))
          }
        }
      }
    } catch (err) {
      if (!sess.closing) {
        console.error(`[claude] ${name}: ${err instanceof Error ? err.message : String(err)}`)
        endTurn(s, sess, err instanceof Error ? err : new Error(String(err)))
      }
    } finally {
      sess.closing = true
      clearTimeout(sess.idleTimer)
      clearTimeout(sess.quiet)
      sess.pending?.cancel()
      sess.box.close()
      if (s.sess === sess) s.sess = undefined
      if (sess.turn) endTurn(s, sess, new Error('Claude Code closed.'))
    }
  }

  // After each answer: how full the context is. Warned once past 85% and again past 95% (then /compact helps).
  async function checkContext(sess: Session, name: string): Promise<void> {
    try {
      const u = await sess.q.getContextUsage()
      sess.context = Math.round(u.percentage)
      const level = sess.context >= 95 ? 95 : sess.context >= 85 ? 85 : 0
      if (level && level !== sess.contextWarned) {
        sess.contextWarned = level
        notify(`Claude Code's conversation in ${name} is ${sess.context}% full. Tell the user briefly; "/compact" shrinks it, "/clear" starts fresh.`)
      }
    } catch {
      /* older CLI: no context numbers */
    }
  }

  /** Send a message: into the open turn (queued or interrupting), or as a new background task. */
  async function send(dir: string, s: ProjectState, content: string | Exclude<SDKUserMessage['message']['content'], string>, text: string, when: 'next' | 'now'): Promise<ToolResult> {
    const sess = await sessionFor(dir, s)
    const write = logOf(dir)
    clearTimeout(sess.idleTimer)
    const uuid = randomUUID()
    const busy = !!sess.turn || running(s)
    write(`\n${cyan(busy ? (when === 'now' ? '▶ You (now, interrupting):' : '▶ You (queued):') : '▶ You (via Orbi):')} ${text}\n`)
    if (busy && when === 'now') {
      sess.interrupted = true
      await sess.q.interrupt().catch(() => undefined)
    }
    sess.box.push(content, when, uuid)
    s.turns.push({ uuid, text: oneLine(text, 80), at: Date.now() })
    if (busy) {
      return { ok: true, taskId: s.taskId, [when === 'now' ? 'interrupted' : 'queued']: true, note: when === 'now' ? 'Claude stopped what it was doing and is reading this message now.' : 'Claude is busy; this message is queued and it reads it as soon as its current step is done.' }
    }
    sess.since = Date.now()
    sess.summary = undefined
    sess.todos = undefined
    const task = deps.tasks().startJob(
      `Claude: ${basename(dir)}`,
      text.slice(0, 200),
      dir,
      inProcessJob(
        (j) =>
          new Promise<void>((done, fail) => {
            sess.turn = { j, sawRunning: !sess.sawState, done, fail }
            // cancel_task on this task = Esc: stop the current step, keep the chat.
            const poll = setInterval(() => {
              if (!j.cancelled()) return
              clearInterval(poll)
              sess.interrupted = true
              sess.pending?.cancel()
              void sess.q.interrupt().catch(() => undefined)
              endTurn(s, sess)
            }, 500)
            const stopPoll = (): void => clearInterval(poll)
            sess.turn.done = () => (stopPoll(), done())
            sess.turn.fail = (e) => (stopPoll(), fail(e))
          })
      )
    )
    s.taskId = task.id
    return { ok: true, taskId: task.id, project: dir, continuing: !!s.sessionId, note: 'Claude is working on it in the background (the user sees it live in the Claude tab). Its permission questions pop up for the user; its questions and plans come to you. You are told when it is done.' }
  }

  function status(dir: string, s: ProjectState): ToolResult {
    const sess = s.sess
    const working = running(s)
    const secs = (t?: number): number | undefined => (t ? Math.round((Date.now() - t) / 1000) : undefined)
    const todos = sess?.todos?.map((t) => `${t.status === 'completed' ? '✓' : t.status === 'in_progress' ? '→' : '·'} ${t.status === 'in_progress' ? t.activeForm ?? t.content : t.content}`)
    return {
      ok: true,
      project: dir,
      working,
      ...(sess?.pending ? { waitingFor: sess.pending.kind === 'plan' ? 'your OK on its plan' : `your answer: ${sess.pending.questions.map((q) => q.question).join(' | ')}` } : {}),
      ...(working && sess ? { forSeconds: secs(sess.since), doingNow: sess.tool, toolForSeconds: sess.tool ? secs(sess.toolSince) : undefined, latest: sess.summary ?? sess.lastText } : {}),
      ...(todos?.length ? { todos } : {}),
      ...(sess?.compacting ? { compacting: true } : {}),
      ...(sess?.context !== undefined ? { contextUsed: `${sess.context}%` } : {}),
      ...(sess?.rateLimit ? { limit: sess.rateLimit } : {}),
      mode: s.mode ?? 'your default',
      ...(s.model ? { model: s.model } : {}),
      open: !!sess,
      lastReply: working ? undefined : s.lastReply ?? (s.sessionId ? '(nothing since Orbi started; the chat can still be continued)' : '(no chat yet)')
    }
  }

  const when = (ms: number): string => new Date(ms).toLocaleString('en-GB', { dateStyle: 'medium', timeStyle: 'short' })
  const titleOf = (c: SDKSessionInfo): string => oneLine(c.customTitle || c.summary || c.firstPrompt || '(untitled)', 90)

  // /resume without a choice: the project's chats (the terminal's too), newest first, shown in the Claude tab.
  async function listChats(dir: string, s: ProjectState): Promise<ToolResult> {
    const { listSessions } = await import('@anthropic-ai/claude-agent-sdk')
    const list = (await listSessions({ dir, limit: 15, includeWorktrees: false })).filter((c) => !c.archived)
    s.listed = list
    logOf(dir)(
      `\n${cyan(`Chats in ${basename(dir)}`)} ${dim('(say "resume 2" or a few words of the title)')}\n` +
        list.map((c, i) => `  ${String(i + 1).padStart(2)}. ${titleOf(c)}  ${dim(when(c.lastModified))}${c.sessionId === s.sessionId ? cyan('  ← current') : ''}`).join('\n') +
        '\n'
    )
    if (!list.length) return { ok: true, chats: [], note: 'No Claude chats in this project yet.' }
    return {
      ok: true,
      chats: list.map((c, i) => ({ n: i + 1, title: titleOf(c), when: when(c.lastModified), current: c.sessionId === s.sessionId })),
      note: 'Shown to the user in the Claude tab. Read out only the few most recent titles briefly; they pick one by number or words, then call claude_code with resume.'
    }
  }

  // /resume <n | words | id>: switch this project to that chat and show its last lines.
  async function resumeChat(dir: string, s: ProjectState, pick: string): Promise<ToolResult> {
    const sdk = await import('@anthropic-ai/claude-agent-sdk')
    const list = s.listed?.length ? s.listed : (s.listed = await sdk.listSessions({ dir, limit: 30, includeWorktrees: false }))
    let chosen: SDKSessionInfo | undefined
    // "latest", "last one", "recent": the newest chat ("resume latest" failed and Orbi listed the chats twice, 2026-12-21).
    if (/^(the )?(latest|last|recent|newest|most recent|previous)( (one|chat|session))?$/i.test(pick.trim())) chosen = list[0]
    else if (/^\d+$/.test(pick)) chosen = list[Number(pick) - 1]
    else chosen = list.find((c) => c.sessionId === pick) ?? list.map((c) => ({ c, score: matchScore(titleOf(c), pick) })).filter((x) => x.score >= 70).sort((a, b) => b.score - a.score)[0]?.c
    if (!chosen) return { ok: false, error: `No chat matches "${pick}". List them first (resume with no choice).` }
    if (chosen.sessionId !== s.sessionId) closeSession(s) // the open process belongs to the other chat
    s.sessionId = chosen.sessionId
    s.lastReply = undefined
    save()
    const write = logOf(dir)
    write(`\n${cyan(`Resumed: ${titleOf(chosen)}`)} ${dim(when(chosen.lastModified))}\n`)
    let last: string[] = []
    try {
      const msgs = await sdk.getSessionMessages(chosen.sessionId, { dir })
      last = msgs
        .filter((m) => m.type === 'user' || m.type === 'assistant')
        .map((m) => {
          const c = (m.message as { content?: unknown })?.content
          const text = typeof c === 'string' ? c : Array.isArray(c) ? c.map((b: { type?: string; text?: string }) => (b.type === 'text' ? b.text ?? '' : '')).join(' ') : ''
          return text.trim() ? `${m.type === 'user' ? 'You' : 'Claude'}: ${oneLine(text, 300)}` : ''
        })
        .filter(Boolean)
        .slice(-6)
      write(last.map((l) => dim('  ' + l)).join('\n') + '\n')
    } catch {
      /* the list still works without a preview */
    }
    void sessionFor(dir, s).catch(() => undefined) // warm it up while the user decides what to say
    return { ok: true, resumed: titleOf(chosen), lastMessages: last, note: 'The next message continues this chat.' }
  }

  // "Undo what Claude just did": the files go back to how they were before the last message Orbi sent.
  async function undoPreview(dir: string, s: ProjectState): Promise<{ uuid: string; text: string; files: string[] }> {
    const last = s.turns.at(-1)
    if (!last) throw new Error('Nothing to undo: Orbi only undoes changes from messages it sent since Claude was opened.')
    const sess = await sessionFor(dir, s)
    const r = await sess.q.rewindFiles(last.uuid, { dryRun: true })
    if (!r.canRewind) throw new Error(`Can't undo that: ${r.error ?? 'no saved copy of the files'}.`)
    return { uuid: last.uuid, text: last.text, files: r.filesChanged ?? [] }
  }

  const MODE_WORDS: Record<string, Mode> = { default: 'default', normal: 'default', ask: 'default', plan: 'plan', planning: 'plan', 'accept edits': 'acceptEdits', acceptedits: 'acceptEdits', 'auto accept': 'acceptEdits', 'auto-accept': 'acceptEdits', auto: 'auto' }

  const claudeCode: Tool = {
    name: 'claude_code',
    description:
      "Work with the user's Claude Code (an AI coding agent) in one of their code projects; the user mostly works through this, so use it well. " +
      'With `message`, it sends that message to Claude Code in that project and Claude works on it in the BACKGROUND (reading, editing and running code under the user\'s own Claude Code permission settings; anything it would ask about pops up for the user). ' +
      "PASS THE USER'S WORDS AS THEY SAID THEM: don't summarize, reword, or add instructions, rules or limits of your own (fix only obvious speech-to-text slips in names). " +
      'While Claude works, a new message is queued (when: "now" interrupts it). The chat continues across messages (new_session: true starts fresh). You are told when it finishes. ' +
      'Claude may ASK the user a question or present a PLAN: you are told; relay it, then call this with `answer` (their words) or `approve: true` for a plan. ' +
      'Without `message` it returns Claude\'s status: working or not, what it is doing right now, its todo list, how full its context is, and its last reply. Use that for "what is Claude doing?" and to read its full reply. ' +
      'stop: true = like Esc (stops the current step, keeps the chat); never cancel_task a Claude task for that. ' +
      'mode switches its permission mode live (plan = plan first, acceptEdits = edit files without asking, auto, default). ' +
      'always_allow: true = the user said "always allow that" to the last permission Claude asked for. undo: true = put the files back as they were before the last message (asks first). ' +
      'screenshot: true sends a picture of the screen with the message ("look at this error"). ' +
      "Claude Code's slash commands work as the message: /resume (no choice = list chats; /resume 2 = switch), /clear, /model <name>, /effort <low|medium|high|xhigh|max>, /compact, /review, /init, /cost, /context, /rename <title>, and the user's custom commands and skills (commands: true lists them). " +
      'The user SEES Claude live in Orbi\'s Terminal window (a Claude tab per project). For "open Claude Code in X" call this without message: it opens that tab and starts Claude so the next message is instant. Never open a terminal and type "claude" for this.',
    parameters: {
      type: 'object',
      properties: {
        project: { type: 'string', description: 'The project folder name (e.g. "dreamwalker", "flabs-backend") or its full path' },
        message: { type: 'string', description: "What to tell Claude Code, in the user's own words. Leave out to get its status and last reply." },
        answer: { type: 'string', description: "The user's answer to Claude's question, or the changes they want to its plan" },
        approve: { type: 'boolean', description: "true = the user approves Claude's plan (it starts working); false = reject it" },
        when: { type: 'string', enum: ['next', 'now'], description: 'Only while Claude is still working: next (default) = queue the message for when its current step is done; now = interrupt it and send this first ("stop, do X instead")' },
        stop: { type: 'boolean', description: 'true = stop what Claude is doing right now (like Esc); the chat is kept' },
        chats: { type: 'boolean', description: "true = list this project's Claude chats (like /resume), incl. ones from the terminal" },
        resume: { type: 'string', description: 'Switch to one of those chats: its number from the list, words from its title, its id, or "latest" for the newest. With message: continue it with that message' },
        new_session: { type: 'boolean', description: 'true = start a new Claude chat instead of continuing the last one' },
        mode: { type: 'string', enum: ['default', 'plan', 'acceptEdits', 'auto'], description: "Switch Claude's permission mode (like Shift+Tab)" },
        always_allow: { type: 'boolean', description: 'true = always allow (in this project) what Claude last asked permission for' },
        undo: { type: 'boolean', description: 'true = undo the file changes Claude made for the last message' },
        screenshot: { type: 'boolean', description: 'true = attach a picture of the screen to the message' },
        commands: { type: 'boolean', description: "true = list Claude Code's slash commands and skills in this project" }
      },
      required: ['project']
    },
    risk: 'low', // each of Claude's own actions asks the user (canUseTool)
    riskFor: (args) => (args.undo === true ? 'high' : 'low'),
    effect: 'upload', // the project's code goes to Anthropic
    // The user's choice (2026-12-20): Orbi never asks before messaging Claude, not even from the phone or in caution
    // mode. Claude Code's own permission settings are the check (anything it would ask still comes to the user).
    // Not for a screenshot (the whole screen goes out) or an undo (files change). To get the question back:
    // Safety → Permissions → claude_code → Ask.
    harmless: true,
    harmlessFor: (args) => args.screenshot !== true && args.undo !== true,
    untrustedOutput: true, // Claude's reply quotes code, files and web pages
    family: 'claude-code',
    async describe(args) {
      const dir = findProject(String(args.project ?? '')) // the pre-check: throws if there is no such project
      const name = basename(dir)
      const msg = typeof args.message === 'string' ? args.message.trim() : ''
      if (args.undo === true) {
        const p = await undoPreview(dir, of(dir))
        return `Undo Claude Code's changes in ${name} from your message "${p.text}": ${p.files.length ? `${p.files.length} file${p.files.length > 1 ? 's' : ''} go back (${p.files.slice(0, 5).map((f) => basename(f)).join(', ')}${p.files.length > 5 ? ', …' : ''})` : 'no files changed'}`
      }
      if (args.stop === true) return `Stop what Claude Code is doing in ${name}`
      if (msg) return `${args.screenshot === true ? 'Send a picture of your screen and ask' : 'Ask'} Claude Code in ${dir}:\n\n    "${msg.slice(0, 300)}"`
      if (typeof args.answer === 'string' || typeof args.approve === 'boolean') return `Answer Claude Code in ${name}`
      return `Check on Claude Code in ${name}`
    },
    async run(args) {
      let dir: string
      try {
        dir = findProject(String(args.project ?? ''))
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : String(err) }
      }
      const s = of(dir)
      const name = basename(dir)
      const write = (t: string): void => logOf(dir)(t) // opens the project's Claude tab only when something is shown
      try {
        let message = typeof args.message === 'string' ? args.message.trim().slice(0, 8000) : ''
        let answer = typeof args.answer === 'string' ? args.answer.trim() : ''
        const pending = s.sess?.pending
        // A plain message while Claude waits on a question is the answer (Orbi sometimes sends it as a message).
        if (pending && !answer && message && !message.startsWith('/') && args.approve === undefined) {
          answer = message
          message = ''
        }
        if (answer || typeof args.approve === 'boolean') {
          if (!pending) return { ok: false, error: `Claude in ${name} isn't waiting for an answer.${answer ? ' Send it as a message instead.' : ''}` }
          write(cyan('▶ You answered:') + ` ${args.approve === true ? 'approved' : args.approve === false && !answer ? 'rejected' : answer}\n`)
          if (pending.kind === 'question') pending.answer(answer || (args.approve ? 'yes' : 'no'))
          else if (args.approve === true && !answer) pending.approve()
          else pending.change(answer || 'Not approved. Ask me what to change.')
          return { ok: true, answered: true, note: 'Claude carries on with that.' }
        }

        // Claude Code's own slash commands. The ones that open a picker or a screen in the terminal are done here;
        // every other one (/compact, /review, /init, /cost, /context, custom commands and skills) goes to Claude as is.
        const slash = /^\/(\S+)\s*([\s\S]*)$/.exec(message)
        const cmd = slash?.[1].toLowerCase()
        const rest = slash?.[2].trim() ?? ''
        if (args.chats === true || (cmd === 'resume' && !rest)) return await listChats(dir, s)
        if (cmd === 'resume' || cmd === 'continue') {
          args = { ...args, resume: rest }
          message = ''
        }
        if (cmd === 'clear' || cmd === 'new' || (args.new_session === true && !running(s))) {
          if (running(s)) return { ok: false, error: `Claude is working in ${name}. Stop it first.` }
          closeSession(s)
          s.sessionId = undefined
          save()
          write(dim('── new chat ──') + '\n')
          if (!message || cmd) return { ok: true, cleared: true, note: 'The next message starts a new Claude chat in this project.' }
        }
        if (cmd === 'model') {
          s.model = rest || undefined
          await s.sess?.q.setModel(s.model)
          write(dim(`── model: ${s.model ?? 'your default'} ──`) + '\n')
          return { ok: true, model: s.model ?? 'default' }
        }
        if (cmd === 'effort') {
          const level = rest.toLowerCase()
          if (!['low', 'medium', 'high', 'xhigh', 'max'].includes(level)) return { ok: false, error: 'Effort is low, medium, high, xhigh or max.' }
          s.effort = level
          await s.sess?.q.applyFlagSettings({ effortLevel: level as 'low' })
          write(dim(`── effort: ${level} ──`) + '\n')
          return { ok: true, effort: level }
        }
        if (cmd === 'rename') {
          if (!rest) return { ok: false, error: 'Rename it to what?' }
          if (!s.sessionId) return { ok: false, error: 'There is no chat to rename yet.' }
          const { renameSession } = await import('@anthropic-ai/claude-agent-sdk')
          await renameSession(s.sessionId, rest.slice(0, 120), { dir })
          write(dim(`── renamed: ${rest} ──`) + '\n')
          return { ok: true, renamed: rest }
        }
        const modeWord = typeof args.mode === 'string' ? args.mode : cmd === 'mode' || cmd === 'plan' ? (cmd === 'plan' ? 'plan' : rest) : ''
        if (modeWord) {
          const mode = (MODES as readonly string[]).includes(modeWord) ? (modeWord as Mode) : MODE_WORDS[modeWord.toLowerCase()]
          if (!mode) return { ok: false, error: 'The modes are default, plan, acceptEdits and auto.' }
          s.mode = mode
          await s.sess?.q.setPermissionMode(mode)
          write(dim(`── mode: ${mode} ──`) + '\n')
          if (!message || cmd) return { ok: true, mode, note: mode === 'plan' ? 'Claude plans first and shows the plan before changing anything.' : undefined }
        }
        if (args.commands === true) {
          const sess = await sessionFor(dir, s)
          const list = await sess.q.supportedCommands()
          write(`\n${cyan(`Commands in ${name}`)}\n` + list.map((c) => `  /${c.name}${c.argumentHint ? ' ' + dim(c.argumentHint) : ''}  ${dim(oneLine(c.description, 80))}`).join('\n') + '\n')
          return { ok: true, commands: list.slice(0, 80).map((c) => `/${c.name}: ${oneLine(c.description, 70)}`), note: 'Shown in the Claude tab. Mention only the few that fit what the user wants.' }
        }
        if (args.always_allow === true) {
          if (!s.lastAsk) return { ok: false, error: "There's nothing Claude asked about that can be always allowed." }
          s.always.add(ruleKey(s.lastAsk.suggestions))
          write(dim(`── always allowed: ${oneLine(s.lastAsk.what, 100)} ──`) + '\n')
          return { ok: true, alwaysAllowed: oneLine(s.lastAsk.what, 160), note: "From now on Claude doesn't ask about this in this project (it saves the rule in its own settings the next time)." }
        }
        if (args.undo === true) {
          if (running(s)) return { ok: false, error: `Claude is working in ${name}. Stop it first.` }
          const p = await undoPreview(dir, s)
          const r = await s.sess!.q.rewindFiles(p.uuid)
          if (!r.canRewind) return { ok: false, error: `Couldn't undo: ${r.error ?? 'unknown reason'}` }
          s.turns.pop()
          write(amber(`↶ Undid the changes from "${p.text}" (${(r.filesChanged?.length ? r.filesChanged : p.files).length} files)`) + '\n')
          return { ok: true, undone: (r.filesChanged?.length ? r.filesChanged : p.files).map((f) => basename(f)), note: 'The files are back. The chat itself still remembers it; tell Claude if it should forget that approach.' }
        }
        if (typeof args.resume === 'string' && args.resume.trim()) {
          if (running(s)) return { ok: false, error: `Claude is working in ${name}. Stop it first, then resume another chat.` }
          const r = await resumeChat(dir, s, args.resume.trim())
          if (!r.ok || !message) return r
        }
        if (args.stop === true) {
          if (!running(s) || !s.sess) return { ok: true, stopped: false, note: `Claude wasn't working in ${name}.` }
          const sess = s.sess
          write(amber('■ Stopped by you (the chat is kept)') + '\n')
          sess.turn?.j.say('Stopped by the user (like Esc); the chat is kept')
          sess.interrupted = true
          sess.pending?.cancel()
          await sess.q.interrupt().catch(() => undefined)
          endTurn(s, sess)
          return { ok: true, stopped: true, note: 'Claude stopped what it was doing (like pressing Esc). The chat is kept: the next message continues it.' }
        }
        if (!message) {
          write('') // shows the project's Claude tab, so "open Claude in X" is something the user can see
          if (!s.sess) void sessionFor(dir, s).catch((err) => console.error(`[claude] couldn't start in ${name}: ${err instanceof Error ? err.message : String(err)}`))
          return status(dir, s)
        }
        if (args.new_session === true && running(s)) return { ok: false, error: `Claude is working in ${name}. Stop it first.` }
        let content: string | Exclude<SDKUserMessage['message']['content'], string> = message
        if (args.screenshot === true) {
          if (!deps.screenshot) return { ok: false, error: "Can't take a screenshot here." }
          const jpeg = await deps.screenshot()
          content = [
            { type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: jpeg.toString('base64') } },
            { type: 'text', text: message }
          ]
        }
        return await send(dir, s, content, args.screenshot === true ? `${message} [+ screenshot]` : message, args.when === 'now' ? 'now' : 'next')
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : String(err) }
      }
    }
  }
  return [claudeCode]
}
