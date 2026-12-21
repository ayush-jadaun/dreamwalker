// SPOTIFY: "play End of the World on Spotify" in the user's own Spotify app (logged in, their Premium), not the
// web player. Orbi opened the Chrome tab titled "... - Spotify", landed on the web player's login page and gave up
// (2026-12-21). The desktop app opens a search by URI (spotify:search:...), and its buttons are visible to Windows
// (UI Automation), so the first song's Play button is pressed exactly: no screenshot, no mouse.

import type { Tool } from './tool'
import { isWindows, psJson } from './windows'
import { NOT_SUPPORTED } from './mac'

const PLAY = String.raw`
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName UIAutomationClient, UIAutomationTypes
$A = [System.Windows.Automation.AutomationElement]
$T = [System.Windows.Automation.TreeScope]
$C = [System.Windows.Automation.ControlType]
$q = $env:DW_QUERY
$norm = { param($s) (($s -replace '\+', ' ') -replace '\s+', ' ').Trim().ToLower() }
$firstPlay = {
  param($root)
  $grid = $root.FindFirst($T::Descendants, (New-Object System.Windows.Automation.PropertyCondition($A::NameProperty, 'Search results')))
  if (-not $grid) { return $null }
  # Each row: the title, "Song • <artist>", and a Play button. The row with the most of the asked-for words in its
  # title + artist wins, ties go to Spotify's own order ("blinding lights" played "Starboy", the first row, and
  # "shape of you ed sheeran" an "analysis" track with the artist in its title, 2026-12-21). A row with none of the
  # words = not this search's results (yet).
  $words = @((& $norm $q) -split ' ' | Where-Object { $_.Length -gt 1 })
  $best = $null; $bestScore = 0
  $w = [System.Windows.Automation.TreeWalker]::ControlViewWalker
  for ($row = $w.GetFirstChild($grid); $row; $row = $w.GetNextSibling($row)) {
    $inside = $row.FindAll($T::Descendants, [System.Windows.Automation.Condition]::TrueCondition)
    $play = $inside | Where-Object { $_.Current.ControlType -eq $C::Button -and ($_.Current.Name -eq 'Play' -or $_.Current.Name -like 'Play *') } | Select-Object -First 1
    if (-not $play) { continue }
    $artist = ($inside | Where-Object { $_.Current.Name -like '*•*' } | Select-Object -First 1).Current.Name
    $text = ' ' + ((& $norm ($row.Current.Name + ' ' + $artist)) -replace '[^\p{L}\p{N} ]', ' ') + ' '
    $score = @($words | Where-Object { $text.Contains(' ' + $_ + ' ') }).Count
    if ($score -gt $bestScore) { $best = [pscustomobject]@{ button = $play; title = $row.Current.Name }; $bestScore = $score }
  }
  $best
}
# The results already on screen (an older search): they stay up for a moment after the box shows the new words,
# and "blinding lights" played the previous search's song (2026-12-21). Wait for a NEW first result.
$old = ''
$p0 = Get-Process Spotify -ErrorAction SilentlyContinue | Where-Object { $_.MainWindowHandle -ne 0 } | Select-Object -First 1
if ($p0) {
  $r0 = $A::FromHandle($p0.MainWindowHandle)
  $null = $r0.FindFirst($T::Descendants, [System.Windows.Automation.Condition]::TrueCondition) # wakes its accessibility
  Start-Sleep -Milliseconds 300
  $b0 = & $firstPlay $r0
  if ($b0) { $old = ($b0.button.GetRuntimeId() -join '.') }
}
$uri = 'spotify:search:' + [uri]::EscapeDataString($q)
Start-Process $uri
$started = Get-Date
$sent = Get-Date
$deadline = (Get-Date).AddSeconds(20)
$btn = $null
$p = $null
while ((Get-Date) -lt $deadline -and -not $btn) {
  Start-Sleep -Milliseconds 700
  $p = Get-Process Spotify -ErrorAction SilentlyContinue | Where-Object { $_.MainWindowHandle -ne 0 } | Select-Object -First 1
  if (-not $p) { continue }
  # The first look only wakes Spotify's accessibility up; the buttons appear on the next ones.
  $root = $A::FromHandle($p.MainWindowHandle)
  # A pop-up inside Spotify (Keyboard Shortcuts, a "what's new") hides everything behind it: close it.
  $pop = $root.FindFirst($T::Descendants, (New-Object System.Windows.Automation.PropertyCondition($A::ControlTypeProperty, $C::Window)))
  if ($pop) {
    $close = $pop.FindFirst($T::Descendants, (New-Object System.Windows.Automation.PropertyCondition($A::NameProperty, 'Close')))
    if ($close) { try { $close.GetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern).Invoke() } catch {} }
    continue
  }
  # The search box must already show THIS search, or the results are still the previous one's.
  $box = $root.FindFirst($T::Descendants, (New-Object System.Windows.Automation.PropertyCondition($A::ControlTypeProperty, $C::ComboBox)))
  if (-not $box) { continue }
  try { $val = $box.GetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern).Current.Value } catch { continue }
  if ((& $norm $val) -ne (& $norm $q)) {
    # Spotify sometimes drops a search sent while it's busy (just after starting a song): send it again.
    if (((Get-Date) - $sent).TotalSeconds -gt 5) { Start-Process $uri; $sent = Get-Date }
    continue
  }
  $btn = & $firstPlay $root
  # Same element as before the search = still the old results (after 6 s: the same search again, nothing re-drew).
  if ($btn -and $old -and ($btn.button.GetRuntimeId() -join '.') -eq $old -and ((Get-Date) - $started).TotalSeconds -lt 6) { $btn = $null }
}
if (-not $p) { @{ ok = $false; error = "Spotify didn't open. Is the Spotify app installed?" } | ConvertTo-Json -Compress; exit }
if (-not $btn) { @{ ok = $false; error = "Spotify showed no songs for that search." } | ConvertTo-Json -Compress; exit }
$track = $btn.title
$btn.button.GetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern).Invoke()
# Playing = Spotify's window title becomes "Artist - Song".
$title = ''
for ($i = 0; $i -lt 10; $i++) {
  Start-Sleep -Milliseconds 400
  $title = (Get-Process -Id $p.Id).MainWindowTitle
  if ($title -and $title.ToLower().Contains($track.ToLower())) { break }
}
@{ ok = $true; track = $track; nowPlaying = $title; verified = [bool]($title -and $title.ToLower().Contains($track.ToLower())) } | ConvertTo-Json -Compress
`

export const playSpotify: Tool = {
  name: 'play_spotify',
  description:
    "Play a song in the user's Spotify app (the desktop app, logged in with their account): searches Spotify for " +
    '`query` (song, optionally with the artist) and plays the first song found. Use this for any "play X on Spotify" ' +
    'and for music in general when the user uses Spotify. Never use the Spotify web player (open.spotify.com) for this. ' +
    'Pause / next / previous: press_keys with the media keys.',
  parameters: { type: 'object', properties: { query: { type: 'string', description: 'The song, e.g. "end of the world sienna spiro"' } }, required: ['query'] },
  risk: 'low',
  effect: 'write',
  harmless: true, // it plays music
  describe: (args) => `Play "${String(args.query ?? '').trim()}" on Spotify`,
  async run(args) {
    if (!isWindows) return { ok: false, error: NOT_SUPPORTED }
    const query = String(args.query ?? '').trim().slice(0, 200)
    if (!query) return { ok: false, error: 'Play what?' }
    try {
      const r = await psJson<Record<string, unknown> & { ok: boolean }>(PLAY, { query }, 35_000)
      return r.ok ? { ...r, ok: true } : { ok: false, error: String(r.error) }
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) }
    }
  }
}

export const SPOTIFY_TOOLS: Tool[] = [playSpotify]
