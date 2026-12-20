// CLAUDE CODE: Orbi hands a coding job to the user's own Claude Code ("open Claude in dreamwalker and ask it
// to add caution mode for phone commands"). Same Claude Code as the terminal (the Agent SDK runs it with the
// user's login, settings and CLAUDE.md), but without a window: Orbi reads every message, and every
// permission Claude asks for goes through Orbi's own confirmation (the laptop dialog, the phone when the
// command came from the phone, or a spoken yes/no). No answer = no.
//
// It runs as a background task (the conversation goes on, "what's Claude doing?" reads its progress, "stop
// Claude" cancels it) and the session is kept per project, so the next message continues the same chat,
// even after a restart.

import { existsSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, isAbsolute, resolve } from 'node:path'
import type { CanUseTool, PermissionResult, SDKMessage, SDKUserMessage } from '@anthropic-ai/claude-agent-sdk'
import { inProcessJob, type JobContext } from '../agent/job.ts'
import type { TaskManager } from '../tasks/tasks.ts'
import { matchScore } from './fuzzy.ts'
import type { Tool } from './tool.ts'

export interface ClaudeDeps {
  tasks: () => TaskManager
  /** Ask the human (laptop dialog / phone / voice). Resolves true only on a clear yes. */
  ask: (action: string) => Promise<boolean>
  sessionsFile: string // where each project's last session id is kept (JSON)
  /** A visible log for a project (the Terminal window's Claude tab), so the user can watch Claude work. */
  log?: (dir: string) => (text: string) => void
}

// ANSI colours for the Claude tab (it's an xterm).
const dim = (t: string): string => `\x1b[90m${t}\x1b[0m`
const cyan = (t: string): string => `\x1b[36m${t}\x1b[0m`
const amber = (t: string): string => `\x1b[33m${t}\x1b[0m`
const clip = (t: string, max: number): string => (t.length > max ? t.slice(0, max) + dim(` … (${t.length - max} more chars)`) : t)

interface ProjectState {
  sessionId?: string
  lastReply?: string
  taskId?: number // set while Claude is working on it
  live?: Live // the open Claude session while it works: more messages can go in
}

// A running Claude session takes more messages while it works, like typing in Claude Code while it's busy:
// 'next' waits for Claude's current step (queued), 'now' interrupts it and goes first.
interface Live {
  send(text: string, when: 'next' | 'now'): Promise<void>
}

/** Messages for Claude as a stream that stays open until close(). */
export function inbox(): { stream: AsyncIterable<SDKUserMessage>; push(text: string, priority: 'next' | 'now'): void; close(): void } {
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
    push(text, priority) {
      if (closed) throw new Error('This Claude session has ended.')
      queue.push({ type: 'user', message: { role: 'user', content: text }, parent_tool_use_id: null, priority })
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

/** "dreamwalker", "flabs backend" or a full path → an existing folder. Throws with the closest names if unsure. */
export function findProject(query: string, known: string[] = knownProjects()): string {
  const q = query.trim()
  if (!q) throw new Error('Which project? Give its folder name or full path.')
  if (isAbsolute(q)) {
    if (existsSync(q) && statSync(q).isDirectory()) return resolve(q)
    throw new Error(`There is no folder ${q}.`)
  }
  const live = known.filter((p) => existsSync(p))
  const ranked = live
    .map((p) => ({ p, score: matchScore(basename(p), q) }))
    .filter((x) => x.score >= 75)
    .sort((a, b) => b.score - a.score)
  if (ranked.length === 0) throw new Error(`No Claude Code project matches "${q}". Give the full folder path instead.`)
  if (ranked.length === 1 || ranked[0].score > ranked[1].score) return ranked[0].p // one clear winner
  const tied = ranked.filter((x) => x.score === ranked[0].score).map((x) => x.p)
  throw new Error(`"${q}" could be: ${tied.slice(0, 5).join(', ')}. Ask the user which one.`)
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

export function claudeTools(deps: ClaudeDeps): Tool[] {
  const state = new Map<string, ProjectState>() // by lower-cased folder
  try {
    const saved = JSON.parse(readFileSync(deps.sessionsFile, 'utf8')) as Record<string, string>
    for (const [dir, sessionId] of Object.entries(saved)) state.set(dir, { sessionId })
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
    if (!s) state.set(k, (s = {}))
    return s
  }
  const running = (s: ProjectState): boolean => s.taskId !== undefined && deps.tasks().get(s.taskId)?.status === 'running'

  async function work(dir: string, message: string, s: ProjectState, j: JobContext): Promise<void> {
    const { query } = await import('@anthropic-ai/claude-agent-sdk') // ESM, loaded on first use
    const name = basename(dir)
    const abort = new AbortController()
    const poll = setInterval(() => j.cancelled() && abort.abort(), 500)
    const write = deps.log?.(dir) ?? ((): void => {})
    write(`\n${cyan('▶ You (via Orbi):')} ${message}\n`)
    const box = inbox()
    box.push(message, 'next')
    // Done = Claude says it's idle (every queued message answered). Older CLIs may not say it: then a quiet
    // few seconds after a result. ponytail: the timer is a guess; drop it once session_state_changed is certain.
    let sawState = false
    let interrupted = false // a 'now' message stopped the current step: its error result is expected
    let quiet: ReturnType<typeof setTimeout> | undefined

    const canUseTool: CanUseTool = async (tool, input): Promise<PermissionResult> => {
      // Claude's multiple-choice questions need a screen; have it ask in words, answered with the next message.
      if (tool === 'AskUserQuestion')
        return { behavior: 'deny', message: 'The user is away from the screen. Put the question in your reply and stop; they will answer in their next message.' }
      j.say(`Waiting for your OK: ${oneLine(describeClaudeTool(tool, input), 120)}`)
      write(amber(`? Waiting for your OK to ${describeClaudeTool(tool, input)}`) + '\n')
      const ok = await deps.ask(`Claude Code (${name}) wants to ${describeClaudeTool(tool, input)}`)
      j.say(ok ? `Allowed: ${tool}` : `Denied: ${tool}`)
      write(ok ? dim('  allowed') + '\n' : amber('  denied') + '\n')
      return ok ? { behavior: 'allow', updatedInput: input } : { behavior: 'deny', message: 'The user said no (or did not answer in time).' }
    }

    try {
      const q = query({
        prompt: box.stream,
        options: {
          cwd: dir,
          resume: s.sessionId,
          abortController: abort,
          canUseTool,
          // No permissionMode: the user's own Claude Code settings decide (their allow rules and defaultMode, e.g.
          // auto). Only what Claude Code itself would stop and ask about comes to Orbi's confirmation.
          env: { ...process.env, CLAUDE_CODE_EMIT_SESSION_STATE_EVENTS: '1' }, // 'idle' = every queued message answered
          settingSources: ['user', 'project', 'local'] // the same Claude Code as the terminal: settings, CLAUDE.md
        }
      })
      s.live = {
        async send(text, when) {
          write(`\n${cyan(when === 'now' ? '▶ You (now, interrupting):' : '▶ You (queued):')} ${text}\n`)
          if (when === 'now') {
            interrupted = true
            await q.interrupt().catch(() => undefined)
          }
          box.push(text, when)
        }
      }
      for await (const m of q as AsyncIterable<SDKMessage>) {
        clearTimeout(quiet)
        if (m.type === 'system' && m.subtype === 'session_state_changed') {
          sawState = true
          if (m.state === 'idle') box.close()
        }
        if ('session_id' in m && typeof m.session_id === 'string' && m.session_id !== s.sessionId) {
          s.sessionId = m.session_id
          save()
        }
        if (m.type === 'assistant' && m.parent_tool_use_id === null) {
          for (const block of m.message.content) {
            if (block.type === 'text' && block.text.trim()) {
              j.say(oneLine(block.text))
              write(`\n${block.text.trim()}\n`)
            } else if (block.type === 'tool_use') {
              j.say(`${block.name} ${oneLine(JSON.stringify(block.input), 100)}`)
              write(cyan(`● ${block.name}`) + ' ' + dim(clip(oneLine(JSON.stringify(block.input), 2000), 400)) + '\n')
            }
          }
        } else if (m.type === 'user' && m.parent_tool_use_id === null && Array.isArray(m.message.content)) {
          for (const block of m.message.content) {
            if (typeof block !== 'object' || block.type !== 'tool_result') continue
            const text = typeof block.content === 'string' ? block.content : Array.isArray(block.content) ? block.content.map((c) => (c.type === 'text' ? c.text : '')).join('\n') : ''
            if (text.trim()) write(dim(clip(text.trim().split('\n').slice(0, 12).map((l) => '  │ ' + l).join('\n'), 1500)) + '\n')
          }
        } else if (m.type === 'result') {
          write(dim(`── ${m.subtype === 'success' ? 'done' : m.subtype} ──`) + '\n')
          if (!sawState) quiet = setTimeout(() => box.close(), 4000)
          if (m.subtype === 'success' && !m.is_error) {
            s.lastReply = m.result
            j.say(`Claude: ${oneLine(m.result)}`)
          } else if (interrupted && !j.cancelled()) {
            interrupted = false
            write(dim('(interrupted)') + '\n') // the session goes on with the new message
          } else {
            const why = 'errors' in m && m.errors.length ? m.errors.join('; ') : m.subtype
            s.lastReply = `(failed: ${why})`
            throw new Error(`Claude Code stopped: ${oneLine(why, 200)}`)
          }
        }
      }
    } finally {
      clearTimeout(quiet)
      box.close()
      s.live = undefined
      clearInterval(poll)
    }
  }

  const claudeCode: Tool = {
    name: 'claude_code',
    description:
      "Work with the user's Claude Code (an AI coding agent) in one of their code projects. With `message`, it sends " +
      'that message to Claude Code in that project folder and Claude works on it in the BACKGROUND (it can read, ' +
      'edit and run code, under the user\'s own Claude Code permission settings; anything Claude Code would ask about asks the user). While Claude is still working, a new message is queued (or with when: "now", interrupts it). The chat continues across messages ' +
      '(new_session: true starts fresh). You are told when it finishes. WITHOUT `message` it returns what Claude ' +
      'last said in that project and whether it is still working; use it to read Claude\'s full reply to the user. ' +
      'Pass the user\'s request to Claude in their own words. To stop Claude, cancel its task.',
    parameters: {
      type: 'object',
      properties: {
        project: { type: 'string', description: 'The project folder name (e.g. "dreamwalker", "flabs-backend") or its full path' },
        message: { type: 'string', description: 'What to tell Claude Code. Leave out to read its last reply.' },
        new_session: { type: 'boolean', description: 'true = start a new Claude chat instead of continuing the last one' },
        when: { type: 'string', enum: ['next', 'now'], description: 'Only while Claude is still working: next (default) = queue the message for when its current step is done; now = interrupt it and send this first ("stop, do X instead")' }
      },
      required: ['project']
    },
    risk: 'low', // each of Claude's own actions asks the user (canUseTool)
    effect: 'upload', // the project's code goes to Anthropic
    harmlessFor: (args) => typeof args.message !== 'string' || !args.message.trim(), // just reading the last reply
    untrustedOutput: true, // Claude's reply quotes code, files and web pages
    family: 'claude-code',
    describe(args) {
      const dir = findProject(String(args.project ?? '')) // the pre-check: throws if there is no such project
      const msg = typeof args.message === 'string' ? args.message.trim() : ''
      return msg ? `Ask Claude Code in ${dir}:\n\n    "${msg.slice(0, 300)}"` : `Read Claude Code's last reply in ${basename(dir)}`
    },
    async run(args) {
      let dir: string
      try {
        dir = findProject(String(args.project ?? ''))
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : String(err) }
      }
      const s = of(dir)
      const message = typeof args.message === 'string' ? args.message.trim().slice(0, 8000) : ''
      if (!message) {
        return {
          ok: true,
          project: dir,
          working: running(s),
          lastReply: s.lastReply ?? (s.sessionId ? '(nothing since Orbi started; the chat can still be continued)' : '(no chat yet)')
        }
      }
      if (running(s)) {
        if (!s.live) return { ok: false, error: `Claude is still starting in ${basename(dir)}. Try again in a moment.` }
        const when = args.when === 'now' ? 'now' : 'next'
        try {
          await s.live.send(message, when)
        } catch (err) {
          return { ok: false, error: err instanceof Error ? err.message : String(err) }
        }
        return { ok: true, taskId: s.taskId, project: dir, [when === 'now' ? 'interrupted' : 'queued']: true, note: when === 'now' ? 'Claude stopped what it was doing and is reading this message now.' : 'Claude is busy; this message is queued and it reads it as soon as its current step is done.' }
      }
      if (args.new_session === true) {
        s.sessionId = undefined
        save()
      }
      try {
        const task = deps.tasks().startJob(`Claude: ${basename(dir)}`, message.slice(0, 200), dir, inProcessJob((j) => work(dir, message, s, j)))
        s.taskId = task.id
        return {
          ok: true,
          taskId: task.id,
          project: dir,
          continuing: !!s.sessionId,
          note: 'Claude is working on it in the background. Its questions for permission will pop up for the user. You will be told when it is done; then read its reply with claude_code (no message).'
        }
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : String(err) }
      }
    }
  }
  return [claudeCode]
}
