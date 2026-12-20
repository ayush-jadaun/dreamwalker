// Privacy & Safety: what stays here and what leaves, in plain words. All true today.
export function PrivacyPage(props: { refusedThisWeek: number }) {
  const rows: Array<[string, string]> = [
    ['Wake word', 'Checked on this computer. No audio leaves before “Hey …”.'],
    ['Your voice after the wake word', 'Sent to Google Gemini to understand and answer you.'],
    ['Screenshots, documents, web searches', 'Only when you ask (or approve): then sent to Gemini.'],
    ['Conversation history', 'Saved on this computer (%APPDATA%\\dreamwalker\\sessions). Google keeps its own copy of a conversation for about 2 hours so it can resume.'],
    ['Action history (Ledger)', 'On this computer only, across restarts.'],
    ['Risky actions', 'Always asked in a Windows dialog no web page can click, or by your spoken yes/no.'],
    ['After it reads outside content', 'Caution mode: every change asks you first, whatever the permissions say.']
  ]
  return (
    <div className="page page-narrow">
      <header className="page-head">
        <h1>Privacy & Safety</h1>
        <p className="page-intro">
          What stays on this computer and what leaves it. {props.refusedThisWeek} action{props.refusedThisWeek === 1 ? ' was' : 's were'} refused
          or denied in the last 7 days.
        </p>
      </header>
      <dl className="diag">
        {rows.map(([k, v]) => (
          <div key={k}>
            <dt>{k}</dt>
            <dd className="privacy-dd">{v}</dd>
          </div>
        ))}
      </dl>
    </div>
  )
}
