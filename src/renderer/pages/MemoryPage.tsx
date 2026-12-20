// MEMORY: what Orbi remembers about you. Facts you asked it to keep (add / edit / forget here or by voice),
// and the automatic notes it writes from recent conversations (read, or clear).

import { useEffect, useState } from 'react'
import type { MemoryInfo } from '../../shared/ipc'
import { cleanError } from '../store'

type Message = { ok: boolean; text: string } | null
const when = (at: number): string => new Date(at).toLocaleString('en-GB', { dateStyle: 'medium', timeStyle: 'short' })

export function MemoryPage(props: { version: number }) {
  const [info, setInfo] = useState<MemoryInfo | null>(null)
  const [message, setMessage] = useState<Message>(null)
  const [draft, setDraft] = useState('')
  const [editing, setEditing] = useState<{ id: number; text: string } | null>(null)
  const [reload, setReload] = useState(0)

  // Reload after any action (a fact remembered by voice shows up too) and after our own.
  useEffect(() => {
    void window.dreamwalker.getMemory().then(setInfo)
  }, [props.version, reload])

  const act = async (action: () => Promise<unknown>, success: string): Promise<boolean> => {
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
    } finally {
      setReload((n) => n + 1)
    }
  }

  return (
    <div className="page">
      <header className="page-head">
        <h1>Memory</h1>
        <p className="page-intro">
          What Orbi remembers about you. Say “remember that…” or “forget that…”, or change it here. Facts are in every new
          conversation; Orbi can also search all your past conversations when you ask about an earlier day.
        </p>
        {message && <p className={message.ok ? 'ok' : 'err'}>{message.text}</p>}
      </header>

      <h2 className="rail-label">Things you asked it to remember</h2>
      <form
        className="field-row"
        onSubmit={(e) => {
          e.preventDefault()
          const text = draft.trim()
          if (text) void act(() => window.dreamwalker.addFact(text), 'Remembered').then((ok) => ok && setDraft(''))
        }}
      >
        <input value={draft} onChange={(e) => setDraft(e.target.value)} maxLength={300} placeholder="e.g. I prefer short answers" aria-label="New fact" />
        <button className="btn btn-solid" type="submit" disabled={!draft.trim()}>
          Remember
        </button>
      </form>

      {!info || info.facts.length === 0 ? (
        <p className="empty">Nothing yet. Try saying “remember that my standup is at 10:30”.</p>
      ) : (
        <div className="task-grid">
          {info.facts.map((f) =>
            editing?.id === f.id ? (
              <form
                key={f.id}
                className="task-card"
                onSubmit={(e) => {
                  e.preventDefault()
                  void act(() => window.dreamwalker.editFact(f.id, editing.text), 'Saved').then((ok) => ok && setEditing(null))
                }}
              >
                <textarea value={editing.text} onChange={(e) => setEditing({ id: f.id, text: e.target.value })} rows={3} maxLength={300} aria-label="Fact" autoFocus />
                <div className="task-foot">
                  <span className="task-line" />
                  <button className="btn" type="button" onClick={() => setEditing(null)}>
                    Cancel
                  </button>
                  <button className="btn btn-solid" type="submit" disabled={!editing.text.trim()}>
                    Save
                  </button>
                </div>
              </form>
            ) : (
              <div key={f.id} className="task-card">
                <div className="task-head">
                  <span>{f.text}</span>
                  <span className="task-time mono">#{f.id}</span>
                </div>
                <div className="task-foot">
                  <span className="task-line dim">{when(f.at)}</span>
                  <button className="btn" onClick={() => setEditing({ id: f.id, text: f.text })}>
                    Edit
                  </button>
                  <button className="btn" onClick={() => void act(() => window.dreamwalker.forgetFact(f.id), 'Forgotten (undo from the Ledger)')}>
                    Forget
                  </button>
                </div>
              </div>
            )
          )}
        </div>
      )}

      <h2 className="rail-label">Notes from recent conversations</h2>
      <p className="dim">
        {info?.auto
          ? 'Written automatically from your last few conversations and carried forward, so a new conversation knows what you were up to. Turn off in Settings → “Remember across days”.'
          : '“Remember across days” is off in Settings, so these notes aren’t used. Facts above still are.'}
      </p>
      {info?.note ? (
        <div className="task-card">
          <pre className="memory-note">{info.note}</pre>
          <div className="task-foot">
            <span className="task-line dim">Rewritten after each conversation; edit facts above instead.</span>
            <button className="btn" onClick={() => void act(() => window.dreamwalker.clearMemoryNote(), 'Notes cleared')}>
              Clear notes
            </button>
          </div>
        </div>
      ) : (
        <p className="empty">No notes yet. They appear after a conversation or two.</p>
      )}

      <p>
        <button className="link-btn" onClick={() => void window.dreamwalker.openMemoryFolder()}>
          Open the folder with the memory files
        </button>{' '}
        <span className="dim mono">{info?.folder}</span>
      </p>
    </div>
  )
}
