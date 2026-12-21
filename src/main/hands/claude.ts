// CLAUDE CODE: Orbi hands a coding job to the user's own Claude Code ("open Claude in dreamwalker and ask it
// to add caution mode for phone commands"). Same Claude Code as the terminal (the Agent SDK runs it with the
// user's login, settings and CLAUDE.md), but without a window: Orbi reads every message, and every
// permission Claude asks for goes through Orbi's own confirmation (the laptop dialog, the phone when the
// command came from the phone, or a spoken yes/no). No answer = no.
//
// It runs as a background task (the conversation goes on, "what's Claude doing?" reads its progress, "stop
// Claude" cancels it) and the session is kept per project, so the next message continues the same chat,
// even after a restart.

import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, isAbsolute, resolve } from 'node:path'
import type { CanUseTool, PermissionResult, SDKMessage, SDKSessionInfo, SDKUserMessage } from '@anthropic-ai/claude-agent-sdk'
import { inProcessJob, type JobContext } from '../agent/job.ts'
import type { TaskManager } from '../tasks/tasks.ts'
import { matchScore } from './fuzzy.ts'
import type { Tool, ToolResult } from './tool.ts'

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
  listed?: SDKSessionInfo[] // the last /resume list shown, so "resume 2" means what the user saw
  model?: string // /model: used from the next message on
}

// A running Claude session takes more messages while it works, like typing in Claude Code while it's busy:
// 'next' waits for Claude's current step (queued), 'now' interrupts it and goes first.
interface Live {
  send(text: string, when: 'next' | 'now'): Promise<void>
  /** Like Esc in Claude Code: stop the current step, keep the chat. */
  stop(): Promise<void>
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
export function findProject(query: string, known: string[] = knownProjects(), extra: () => string[] = () => foldersUnder(searchRoots())): string {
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
    // Done: close the input. After an interrupt the CLI may stay up even so (seen 2026-12-21), so it's ended
    // after a moment; that abort is expected, not a failure.
    let finishing = false
    let endTimer: ReturnType<typeof setTimeout> | undefined
    const finish = (): void => {
      finishing = true
      box.close()
      endTimer ??= setTimeout(() => abort.abort(), 3000)
    }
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
          model: s.model,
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
        },
        async stop() {
          write(amber('■ Stopped by you (the chat is kept)') + '\n')
          j.say('Stopped by the user (like Esc); the chat is kept')
          interrupted = true
          await q.interrupt().catch(() => undefined)
        }
      }
      for await (const m of q as AsyncIterable<SDKMessage>) {
        clearTimeout(quiet)
        if (m.type === 'system' && m.subtype === 'session_state_changed') {
          sawState = true
          if (m.state === 'idle') finish()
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
          if (!sawState) quiet = setTimeout(finish, 4000)
          if (m.subtype === 'success' && !m.is_error) {
            s.lastReply = m.result
            j.say(`Claude: ${oneLine(m.result, 1500)}`)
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
    } catch (err) {
      if (!finishing || j.cancelled()) throw err
    } finally {
      clearTimeout(quiet)
      clearTimeout(endTimer)
      box.close()
      s.live = undefined
      clearInterval(poll)
    }
  }

  const when = (ms: number): string => new Date(ms).toLocaleString('en-GB', { dateStyle: 'medium', timeStyle: 'short' })
  const titleOf = (c: SDKSessionInfo): string => oneLine(c.customTitle || c.summary || c.firstPrompt || '(untitled)', 90)

  // /resume without a choice: the project's chats (the terminal's too), newest first, shown in the Claude tab.
  async function listChats(dir: string, s: ProjectState): Promise<ToolResult> {
    const { listSessions } = await import('@anthropic-ai/claude-agent-sdk')
    const list = (await listSessions({ dir, limit: 15, includeWorktrees: false })).filter((c) => !c.archived)
    s.listed = list
    const write = deps.log?.(dir)
    write?.(`\n${cyan(`Chats in ${basename(dir)}`)} ${dim('(say "resume 2" or a few words of the title)')}\n` +
      list.map((c, i) => `  ${String(i + 1).padStart(2)}. ${titleOf(c)}  ${dim(when(c.lastModified))}${c.sessionId === s.sessionId ? cyan('  ← current') : ''}`).join('\n') + '\n')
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
    s.sessionId = chosen.sessionId
    s.lastReply = undefined
    save()
    const write = deps.log?.(dir)
    write?.(`\n${cyan(`Resumed: ${titleOf(chosen)}`)} ${dim(when(chosen.lastModified))}\n`)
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
      write?.(last.map((l) => dim('  ' + l)).join('\n') + '\n')
    } catch {
      /* the list still works without a preview */
    }
    return { ok: true, resumed: titleOf(chosen), lastMessages: last, note: 'The next message continues this chat.' }
  }

  const claudeCode: Tool = {
    name: 'claude_code',
    description:
      "Work with the user's Claude Code (an AI coding agent) in one of their code projects. With `message`, it sends " +
      'that message to Claude Code in that project folder and Claude works on it in the BACKGROUND (it can read, ' +
      'edit and run code, under the user\'s own Claude Code permission settings; anything Claude Code would ask about asks the user). While Claude is still working, a new message is queued (or with when: "now", interrupts it). The chat continues across messages ' +
      '(new_session: true starts fresh). You are told when it finishes. WITHOUT `message` it returns what Claude ' +
      'last said in that project and whether it is still working; use it to read Claude\'s full reply to the user. ' +
      'Pass the user\'s request to Claude in their own words. To STOP Claude ("stop Claude", "stop that"), call this with stop: true: like Esc, it stops the current step and keeps the chat. Never cancel_task a Claude task for that. Claude Code\'s slash commands work as the message: /resume (no choice = list chats; /resume 2 = switch), /clear (new chat), /model <name>, /compact, /review, /init, /cost, /context and the user\'s custom commands and skills. The user SEES Claude live in ' +
      'Orbi\'s Terminal window (a Claude tab per project, it opens by itself): for "open Claude Code in X" or "show me what Claude is doing", ' +
      'call this (without message it shows that tab). Never open a terminal and type "claude" for this: that starts a second, separate Claude.',
    parameters: {
      type: 'object',
      properties: {
        project: { type: 'string', description: 'The project folder name (e.g. "dreamwalker", "flabs-backend") or its full path' },
        message: { type: 'string', description: 'What to tell Claude Code. Leave out to read its last reply.' },
        chats: { type: 'boolean', description: 'true = list this project\'s Claude chats (like /resume), incl. ones from the terminal' },
        resume: { type: 'string', description: 'Switch to one of those chats: its number from the list, words from its title, its id, or "latest" for the newest. With message: continue it with that message' },
        stop: { type: 'boolean', description: 'true = stop what Claude is doing right now (like Esc); the chat is kept' },
        new_session: { type: 'boolean', description: 'true = start a new Claude chat instead of continuing the last one' },
        when: { type: 'string', enum: ['next', 'now'], description: 'Only while Claude is still working: next (default) = queue the message for when its current step is done; now = interrupt it and send this first ("stop, do X instead")' }
      },
      required: ['project']
    },
    risk: 'low', // each of Claude's own actions asks the user (canUseTool)
    effect: 'upload', // the project's code goes to Anthropic
    // The user's choice (2026-12-20): Orbi never asks before messaging Claude, not even from the phone or in caution
    // mode. Claude Code's own permission settings are the check (anything it would ask still comes to the user).
    // To get the question back: Safety → Permissions → claude_code → Ask.
    harmless: true,
    untrustedOutput: true, // Claude's reply quotes code, files and web pages
    family: 'claude-code',
    describe(args) {
      const dir = findProject(String(args.project ?? '')) // the pre-check: throws if there is no such project
      const msg = typeof args.message === 'string' ? args.message.trim() : ''
      if (args.stop === true) return `Stop what Claude Code is doing in ${basename(dir)}`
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
      let message = typeof args.message === 'string' ? args.message.trim().slice(0, 8000) : ''
      // Claude Code's own slash commands. The ones that open a picker or a screen in the terminal are done here;
      // every other one (/compact, /review, /init, /cost, /context, custom commands and skills) goes to Claude as is.
      const slash = /^\/(\S+)\s*([\s\S]*)$/.exec(message)
      const cmd = slash?.[1].toLowerCase()
      if (args.chats === true || (cmd === 'resume' && !slash?.[2].trim())) return listChats(dir, s)
      if (cmd === 'resume' || cmd === 'continue') {
        args = { ...args, resume: slash?.[2].trim() }
        message = ''
      }
      if (cmd === 'clear' || cmd === 'new') {
        if (running(s)) return { ok: false, error: `Claude is working in ${basename(dir)}. Stop it first.` }
        s.sessionId = undefined
        save()
        deps.log?.(dir)?.(dim('── new chat (the next message starts it) ──') + '\n')
        return { ok: true, cleared: true, note: 'The next message starts a new Claude chat in this project.' }
      }
      if (cmd === 'model') {
        s.model = slash?.[2].trim() || undefined
        deps.log?.(dir)?.(dim(`── model: ${s.model ?? 'your default'} (from the next message) ──`) + '\n')
        return { ok: true, model: s.model ?? 'default', note: 'Used from the next message on.' }
      }
      if (typeof args.resume === 'string' && args.resume.trim()) {
        if (running(s)) return { ok: false, error: `Claude is working in ${basename(dir)}. Stop it first, then resume another chat.` }
        const r = await resumeChat(dir, s, args.resume.trim())
        if (!r.ok || !message) return r
      }
      if (args.stop === true) {
        if (!running(s) || !s.live) return { ok: true, stopped: false, note: `Claude wasn't working in ${basename(dir)}.` }
        await s.live.stop()
        return { ok: true, stopped: true, note: 'Claude stopped what it was doing (like pressing Esc). The chat is kept: the next message continues it.' }
      }
      if (!message) {
        deps.log?.(dir) // shows the project's Claude tab, so "open Claude in X" is something the user can see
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
