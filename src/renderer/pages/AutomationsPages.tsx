// AUTOMATIONS: Routines (hands/routines.ts) and Watcher (agent/watch.ts). Saving, deleting and starting a
// watch are real tool calls in main (Gatekeeper, Ledger, undo), exactly like Undo and Cancel. Running a
// routine is a typed request: the agent runs each step with its tools, each one checked as usual.

import { useEffect, useState } from 'react'
import type { RoutineInfo, TaskInfo } from '../../shared/ipc'
import { cleanError } from '../store'
import { useWindowVisible } from '../visibility'
import { TaskCard } from './TasksPage'

type Message = { ok: boolean; text: string } | null

// Runs one page action and turns its outcome into a line for the page head. True when it worked.
async function attempt(action: () => Promise<unknown>, setMessage: (m: Message) => void, success: string): Promise<boolean> {
  setMessage(null)
  try {
    const r = (await action()) as Record<string, unknown> | undefined
    if (r && r.ok === false) {
      setMessage({ ok: false, text: String(r.error ?? 'That didn’t work.') })
      return false
    }
    setMessage({ ok: true, text: success })
    return true
  } catch (err) {
    setMessage({ ok: false, text: cleanError(err) })
    return false
  }
}

export function RoutinesPage(props: { version: number }) {
  const [routines, setRoutines] = useState<RoutineInfo[]>([])
  const [message, setMessage] = useState<Message>(null)
  const [editing, setEditing] = useState<{ original: string | null; name: string; steps: string } | null>(null)
  const [reload, setReload] = useState(0)

  // Reload when any action finishes (a routine saved by voice shows up too) and after our own.
  useEffect(() => {
    void window.dreamwalker.listRoutines().then(setRoutines)
  }, [props.version, reload])

  const save = async (): Promise<void> => {
    if (!editing) return
    const steps = editing.steps.split('\n').map((s) => s.trim()).filter(Boolean)
    const name = editing.name.trim()
    const ok = await attempt(() => window.dreamwalker.saveRoutine(name, steps), setMessage, `Saved “${name}”`)
    // Renamed: the new one is saved, so the old name goes (its own undoable action).
    if (ok && editing.original && editing.original.toLowerCase() !== name.toLowerCase()) {
      await attempt(() => window.dreamwalker.deleteRoutine(editing.original as string), setMessage, `Saved “${name}”`)
    }
    if (ok) setEditing(null)
    setReload((n) => n + 1)
  }

  return (
    <div className="page">
      <header className="page-head">
        <h1>Routines</h1>
        <p className="page-intro">
          A name and a few steps in your own words. Teach one by voice (“when I say study mode: close games, open my notes”)
          or here, then say its name to run it. Every step is checked like any request.
        </p>
        {message && <p className={message.ok ? 'ok' : 'err'}>{message.text}</p>}
      </header>

      {editing ? (
        <form
          className="task-card routine-edit"
          onSubmit={(e) => {
            e.preventDefault()
            void save()
          }}
        >
          <div className="field-row">
            <input
              value={editing.name}
              onChange={(e) => setEditing({ ...editing, name: e.target.value })}
              maxLength={60}
              placeholder="What you’ll say, e.g. back home"
              aria-label="Routine name"
              autoFocus
            />
          </div>
          <textarea
            value={editing.steps}
            onChange={(e) => setEditing({ ...editing, steps: e.target.value })}
            rows={6}
            placeholder={'One step per line, e.g.\nopen Docker Desktop\nopen VS Code\nset the volume to 30'}
            aria-label="Steps, one per line"
          />
          <div className="task-foot">
            <span className="task-line">Up to 15 steps.</span>
            <button className="btn" type="button" onClick={() => setEditing(null)}>
              Cancel
            </button>
            <button className="btn btn-solid" type="submit" disabled={!editing.name.trim() || !editing.steps.trim()}>
              Save
            </button>
          </div>
        </form>
      ) : (
        <p>
          <button className="btn" onClick={() => setEditing({ original: null, name: '', steps: '' })}>
            New routine
          </button>
        </p>
      )}

      {routines.length === 0 ? (
        <p className="empty">No routines yet. Try “when I say back home, open Docker and VS Code”.</p>
      ) : (
        <div className="task-grid">
          {routines.map((r) => (
            <div key={r.name} className="task-card">
              <div className="task-head">
                <strong>{r.name}</strong>
                <span className="task-time">
                  {r.runs} run{r.runs === 1 ? '' : 's'}
                </span>
              </div>
              <ol className="routine-steps">
                {r.steps.map((step, i) => (
                  <li key={i}>{step}</li>
                ))}
              </ol>
              <div className="task-foot">
                <span className="task-line mono">
                  saved {new Date(r.saved).toLocaleDateString('en-GB', { day: '2-digit', month: 'short' })}
                </span>
                <button className="link-btn" onClick={() => setEditing({ original: r.name, name: r.name, steps: r.steps.join('\n') })}>
                  Edit
                </button>
                <button
                  className="link-btn"
                  onClick={() =>
                    void attempt(() => window.dreamwalker.deleteRoutine(r.name), setMessage, `Deleted “${r.name}” (Undo in the Ledger)`).then(() =>
                      setReload((n) => n + 1)
                    )
                  }
                >
                  Delete
                </button>
                <button
                  className="btn"
                  onClick={() => void attempt(() => window.dreamwalker.sayText(`Run my routine "${r.name}"`), setMessage, `Running “${r.name}”`)}
                >
                  Run
                </button>
              </div>
            </div>
          ))}
        </div>
      )}
    </div>
  )
}

const WATCH_PREFIX = 'Watch: ' // the task title watch_screen gives each watch (agent/watch.ts)
export const watchesOf = (tasks: TaskInfo[]): TaskInfo[] => tasks.filter((t) => t.title.startsWith(WATCH_PREFIX))
export const watchingLine = (tasks: TaskInfo[]): string => {
  const n = watchesOf(tasks).filter((t) => t.status === 'running').length
  return n === 0 ? 'Off' : `${n} watch${n === 1 ? '' : 'es'} running`
}

export function WatcherPage(props: { tasks: TaskInfo[]; now: number; onCancel(id: number): void }) {
  const visible = useWindowVisible()
  const [condition, setCondition] = useState('')
  const [minutes, setMinutes] = useState(30)
  const [busy, setBusy] = useState(false)
  const [message, setMessage] = useState<Message>(null)
  const watches = watchesOf(props.tasks)

  return (
    <div className="page">
      <header className="page-head">
        <h1>Watcher</h1>
        <p className="page-intro">
          It looks at your screen every 10 seconds and tells you when something appears (“the download says Done”). Each look
          sends a small screenshot to the AI, so starting a watch asks first. Two at a time, up to 60 minutes.
        </p>
        {message && <p className={message.ok ? 'ok' : 'err'}>{message.text}</p>}
      </header>

      <form
        className="field-row watch-form"
        onSubmit={(e) => {
          e.preventDefault()
          setBusy(true)
          const what = condition.trim()
          void attempt(() => window.dreamwalker.watchScreen(what, minutes), setMessage, `Watching for “${what}”`).then((ok) => {
            setBusy(false)
            if (ok) setCondition('')
          })
        }}
      >
        <input
          value={condition}
          onChange={(e) => setCondition(e.target.value)}
          maxLength={200}
          placeholder="What should appear, e.g. the build says Succeeded"
          aria-label="What to watch for"
        />
        <input
          type="number"
          className="watch-minutes"
          min={1}
          max={60}
          value={minutes}
          onChange={(e) => setMinutes(Number(e.target.value))}
          aria-label="Minutes"
        />
        <span className="dim">min</span>
        <button className="btn" type="submit" disabled={busy || !condition.trim()}>
          {busy ? 'Asking…' : 'Start watching'}
        </button>
      </form>

      {watches.length === 0 ? (
        <p className="empty">No watches yet. Or say “tell me when the download finishes”.</p>
      ) : (
        <div className="task-grid">
          {watches.map((t) => (
            <TaskCard key={t.id} task={t} now={props.now} visible={visible} title={t.title.slice(WATCH_PREFIX.length)} onCancel={props.onCancel} />
          ))}
        </div>
      )}
    </div>
  )
}
