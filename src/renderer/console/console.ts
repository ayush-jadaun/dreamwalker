// The terminal window. One xterm per tab; shell tabs send your keys to main, Claude tabs are read-only.
import '@fontsource-variable/geist'
import '@fontsource-variable/geist-mono'
import '@xterm/xterm/css/xterm.css'
import './console.css'
import { Terminal } from '@xterm/xterm'
import { FitAddon } from '@xterm/addon-fit'
import type { ConsoleTab } from '../../shared/ipc'

const api = window.dreamwalkerConsole
const tabsEl = document.querySelector<HTMLElement>('.tabs')!
const panesEl = document.querySelector<HTMLElement>('.panes')!
const emptyEl = document.querySelector<HTMLElement>('.empty')!

interface View { tab: ConsoleTab; term: Terminal; fit: FitAddon; pane: HTMLElement; opened: boolean }
const views = new Map<number, View>()
let current: number | null = null
let wanted: number | null = null // asked to show before its tab arrived

function view(tab: ConsoleTab): View {
  let v = views.get(tab.id)
  if (v) return ((v.tab = tab), v)
  const term = new Terminal({
    fontFamily: "'Geist Mono Variable', Consolas, monospace",
    fontSize: 13,
    cursorBlink: tab.kind === 'shell',
    disableStdin: tab.kind !== 'shell',
    scrollback: 5000,
    convertEol: false,
    theme: { background: '#0e1013', foreground: '#e6e8eb', cursor: '#7fd3e6', selectionBackground: 'rgba(127,211,230,0.25)' }
  })
  const fit = new FitAddon()
  term.loadAddon(fit)
  const pane = document.createElement('div')
  pane.className = 'pane'
  pane.hidden = true
  panesEl.append(pane)
  if (tab.kind === 'shell') term.onData((d) => api.input(tab.id, d))
  term.onResize(({ cols, rows }) => api.resize(tab.id, cols, rows))
  // Ctrl+C copies when text is selected (else it goes to the shell as an interrupt); Ctrl+V pastes.
  term.attachCustomKeyEventHandler((e) => {
    if (e.type !== 'keydown' || !e.ctrlKey) return true
    if (e.key === 'c' && term.hasSelection()) return void navigator.clipboard.writeText(term.getSelection()), false
    if (e.key === 'v') return void navigator.clipboard.readText().then((t) => tab.kind === 'shell' && api.input(tab.id, t)), false
    return true
  })
  v = { tab, term, fit, pane, opened: false }
  views.set(tab.id, v)
  return v
}

function select(id: number): void {
  const v = views.get(id)
  if (!v) return void (wanted = id)
  current = id
  api.selected(id)
  for (const o of views.values()) o.pane.hidden = o !== v
  if (!v.opened) {
    v.term.open(v.pane)
    v.opened = true
  }
  v.fit.fit()
  api.resize(id, v.term.cols, v.term.rows)
  v.term.focus()
  drawTabs()
}

function drawTabs(): void {
  tabsEl.replaceChildren(
    ...[...views.values()].map((v) => {
      const b = document.createElement('button')
      b.className = 'tab' + (v.tab.alive ? ' live' : '')
      b.setAttribute('role', 'tab')
      b.setAttribute('aria-selected', String(v.tab.id === current))
      b.title = v.tab.cwd
      const dot = document.createElement('span')
      dot.className = 'dot'
      const kind = document.createElement('span')
      kind.className = 'kind'
      kind.textContent = v.tab.kind === 'shell' ? '>_' : '✻'
      const name = document.createElement('span')
      name.textContent = v.tab.title
      const x = document.createElement('span')
      x.className = 'x'
      x.textContent = '×'
      x.title = v.tab.kind === 'shell' ? 'Close (ends the shell)' : 'Close'
      x.onclick = (e) => {
        e.stopPropagation()
        api.close(v.tab.id)
      }
      b.append(dot, kind, name, x)
      b.onclick = () => select(v.tab.id)
      return b
    })
  )
  emptyEl.hidden = views.size > 0
}

api.onTabs((tabs) => {
  const ids = new Set(tabs.map((t) => t.id))
  for (const [id, v] of views) if (!ids.has(id)) (v.term.dispose(), v.pane.remove(), views.delete(id))
  for (const t of tabs) view(t)
  if (wanted !== null && views.has(wanted)) select(wanted), (wanted = null)
  else if (current === null || !views.has(current)) {
    const last = tabs[tabs.length - 1]
    if (last) select(last.id)
    else current = null
  }
  drawTabs()
})
api.onData((id, data) => {
  const v = views.get(id)
  if (v) v.term.write(data)
})
api.onSelect((id) => select(id))
window.addEventListener('resize', () => {
  const v = current === null ? undefined : views.get(current)
  if (v?.opened) v.fit.fit()
})
api.ready()
