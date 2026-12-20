// Terminal tools. run_command is the most powerful tool Dreamwalker has, so it is HIGH risk with no
// undo: it always asks (unless you allow-list it), shows the exact command in the confirmation, has a
// timeout and an output cap, and its output counts as outside content (caution mode).
//
// Here the AI's text IS code: that's the point of the tool. The protection is the human seeing the
// exact command and saying yes, not escaping. The command still travels as data (env var) into a
// fixed wrapper script, so the wrapper itself can't be broken.

import { runPowerShell, runProgram, type RunResult } from './process'
import { folderInside } from './files'
import type { Tool } from './tool'
import { isWindows } from './windows'
import { isMac, NOT_SUPPORTED, zshCommand } from './mac'
import type { Terminals } from '../terminals'

const MAX_OUTPUT_CHARS = 8000

export const runCommand: Tool = {
  name: 'run_command',
  description: isMac
    ? 'Run a zsh command on this Mac and return its output (e.g. "git status", "ifconfig", "ls *.pdf"). ' +
      'Optional folder to run it in. Times out after 60 s. The user must approve every command.'
    : 'Run a PowerShell command and return its output (e.g. "git status", "ipconfig", "Get-ChildItem *.pdf"). ' +
      'Optional folder to run it in. Times out after 60 s. The user must approve every command.',
  parameters: {
    type: 'object',
    properties: { command: { type: 'string' }, folder: { type: 'string' } },
    required: ['command']
  },
  risk: 'high',
  effect: 'write',
  untrustedOutput: true,
  describe: (args) => `Run this command in ${isMac ? 'zsh' : 'PowerShell'}:\n\n    ${String(args.command)}`,
  async run(args) {
    if (!isWindows && !isMac) return { ok: false, error: NOT_SUPPORTED }
    if (typeof args.command !== 'string' || !args.command.trim()) return { ok: false, error: 'command is required' }
    let cwd: string
    try {
      cwd = await folderInside(args.folder)
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) }
    }
    const zsh = isMac ? zshCommand(args.command) : null
    const r: RunResult = zsh
      ? await runProgram(zsh.file, zsh.args, { timeoutMs: 60_000, maxOutputBytes: 64 * 1024, cwd, env: zsh.env })
      : await runPowerShell(
          // Our fixed wrapper: build the command from the env var and run it, errors included in output.
          '& ([scriptblock]::Create($env:DW_CMD)) 2>&1 | Out-String -Width 200',
          { cmd: args.command },
          { timeoutMs: 60_000, maxOutputBytes: 64 * 1024, cwd }
        )
    const output = (r.stdout + (r.stderr ? `\n${r.stderr}` : '')).trim()
    const result = {
      exitCode: r.exitCode,
      output: output.slice(0, MAX_OUTPUT_CHARS),
      truncated: r.truncated || output.length > MAX_OUTPUT_CHARS,
      timedOut: r.timedOut,
      folder: cwd
    }
    if (r.timedOut) return { ok: false, error: 'The command ran longer than 60 s and was stopped.', ...result }
    if (r.exitCode !== 0) return { ok: false, error: `The command failed (exit code ${r.exitCode}).`, ...result }
    return { ok: true, ...result }
  }
}

// The terminal WINDOW (main/terminals.ts): a real PowerShell the user sees, that Orbi can type into and read.
// Typing a command is the same power as run_command, so it asks the same way (high risk, exact text shown).
export function terminalTools(terms: () => Terminals): Tool[] {
  const tabArg = (v: unknown): number | undefined => (typeof v === 'number' && Number.isInteger(v) ? v : undefined)
  const fail = (err: unknown): { ok: false; error: string } => ({ ok: false, error: err instanceof Error ? err.message : String(err) })
  return [
    {
      name: 'open_terminal',
      description:
        `Open a NEW visible terminal (${isMac ? 'zsh' : 'PowerShell'}) in Dreamwalker's Terminal window, optionally in a folder. The user sees it and ` +
        'can type in it too. Then use terminal_run to type commands into it and see their output, and terminal_read to look at it again. ' +
        'Prefer this over run_command when the user wants to see it happen, or for long-running or interactive programs (npm run dev, a server, a REPL).',
      parameters: { type: 'object', properties: { folder: { type: 'string' } } },
      risk: 'low',
      effect: 'write',
      describe: (args) => `Open a terminal${args.folder ? ` in "${String(args.folder)}"` : ''}`,
      async run(args) {
        if (!isWindows && !isMac) return { ok: false, error: NOT_SUPPORTED }
        try {
          const tab = await terms().openShell(await folderInside(args.folder))
          return { ok: true, tab: tab.id, folder: tab.cwd, note: 'Shown to the user. Type into it with terminal_run.' }
        } catch (err) {
          return fail(err)
        }
      }
    },
    {
      name: 'terminal_run',
      description:
        'Type a command into an open terminal tab and press Enter, then return what it printed (waits until the output goes quiet, ' +
        'up to wait_seconds, default 15). If stillRunning is true the program is still going (a server, a build): check later with terminal_read. ' +
        'interrupt: true sends Ctrl+C first (to stop what is running; command can then be empty). tab = the id from open_terminal (default: the newest shell). ' +
        'The user must approve every command.',
      parameters: {
        type: 'object',
        properties: { command: { type: 'string' }, tab: { type: 'integer' }, interrupt: { type: 'boolean' }, wait_seconds: { type: 'integer' } },
        required: ['command']
      },
      risk: 'high',
      riskFor: (args) => (String(args.command ?? '').trim() ? 'high' : 'low'), // only Ctrl+C: stopping is safe
      effect: 'write',
      untrustedOutput: true,
      family: 'terminal',
      describe(args) {
        const cmd = String(args.command ?? '').trim()
        const stop = args.interrupt === true ? 'Press Ctrl+C in the terminal' : ''
        if (!cmd && !stop) throw new Error('command is required (or interrupt: true)')
        return cmd ? `${stop ? stop + ', then type' : 'Type'} this into the terminal and press Enter:\n\n    ${cmd.slice(0, 2000)}` : stop
      },
      async run(args) {
        const cmd = typeof args.command === 'string' ? args.command : ''
        if (cmd.length > 4000) return { ok: false, error: 'That command is too long (max 4000 characters).' }
        try {
          const r = await terms().run(tabArg(args.tab), cmd.trim() ? cmd : '', { interrupt: args.interrupt === true, waitSeconds: typeof args.wait_seconds === 'number' ? args.wait_seconds : undefined })
          return { ok: true, ...r }
        } catch (err) {
          return fail(err)
        }
      }
    },
    {
      name: 'terminal_read',
      description:
        'Read what is on a terminal tab now (its last lines): a shell from open_terminal, or a Claude Code log. Default: the newest tab. ' +
        'Also lists the open tabs.',
      parameters: { type: 'object', properties: { tab: { type: 'integer' }, lines: { type: 'integer' } } },
      risk: 'low',
      effect: 'read',
      harmless: true,
      untrustedOutput: true,
      family: 'terminal',
      async run(args) {
        try {
          const r = await terms().read(tabArg(args.tab), typeof args.lines === 'number' ? args.lines : 60)
          return { ok: true, ...r, tabs: terms().list() }
        } catch (err) {
          return fail(err)
        }
      }
    }
  ]
}

export const SHELL_TOOLS: Tool[] = [runCommand]
