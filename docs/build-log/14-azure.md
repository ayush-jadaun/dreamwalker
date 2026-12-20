# Build log 14: Azure OpenAI as the AI provider

Why: the team has Azure credits and Gemini is paid. So Orbi can now run on Azure OpenAI, with Gemini
kept as the alternative. `DREAMWALKER_AI=azure|gemini` picks it (default: azure when
`AZURE_OPENAI_ENDPOINT` + `AZURE_OPENAI_API_KEY` are set). Setup: README, "AI provider".

| Job | Gemini | Azure |
|---|---|---|
| Voice (live, tools) | `gemini-3.8-live`, `link/gemini.ts` | `gpt-realtime-2.1`, `link/azure.ts` |
| Documents, research planning, screen watch, PDF/image reading, memory | Gemini Flash | `gpt-5.4-mini`, Responses API (`agent/azureText.ts`) |
| Web search | Gemini + Google Search grounding | `gpt-5.4-mini` + the Responses API's own `web_search` tool |

No new packages: the realtime socket is Node's built-in `WebSocket` (it takes an `api-key` header as a
non-standard option), the text calls are `fetch`.

## The contract

`link/link.ts` is everything `index.ts` uses: the events (`LinkEvents`), the tool call / result types, the
system instruction and `VoiceLink` (connect, restart, simulateDrop, sendAudio, endAudio, sendToolResults,
nudge, sayText). Both links implement it; the Brain did not change. The only change to the shared types:
Gemini's `scheduling: WHEN_IDLE` became a neutral `whenIdle: true`.

## How each Gemini behaviour maps

| Behaviour | Gemini | Azure (`link/azure.ts`) |
|---|---|---|
| Mic format | 16 kHz PCM | wants 24 kHz: each 20 ms chunk is upsampled (`link/resample.ts`, linear, 320 → 480 samples) |
| End of turn | Gemini VAD, low sensitivity, 700 ms | `server_vad`, 700 ms of silence |
| "Mic off" (`audioStreamEnd`) | a flag | 800 ms of silence appended, so the VAD ends the turn by itself |
| Barge-in (B2) | `interrupted` | `speech_started` while a response runs **or our estimate says its audio is still playing** (Azure streams faster than real time) → `onInterrupted` (speaker stops at once, the rest is stale) + `conversation.item.truncate` to what was heard; `interrupt_response` cancels it on the server |
| Transcripts | streamed both ways | Orbi's: streamed; the user's: whisper-1, **one piece per utterance, after it ends** |
| Tool calls | `toolCall` message | read from `response.done`; calls in a cancelled response are never run |
| End of reply | `generationComplete`, later `turnComplete` | both fired at `response.done` |
| Tool result with a screenshot | image part of the function response | function output (text) + a user message with the image right after |
| Non-blocking tool + WHEN_IDLE | built in | the call gets an immediate `{ ok: true, started }` output (the model says it started); the real result goes in later as a system note, and a reply is asked for only when no response runs and the user isn't talking |
| One reply at a time | n/a | `response.create` only when idle; otherwise owed until `response.done` |
| Typed text mid-answer | interrupts | `response.cancel`, then the new turn |

## Reconnect (B6) without resumption

Azure has no resume handle: every drop gives a **new, blank** session. What the link does:

1. **Our own copy of the conversation.** It keeps short lines: what the user said (transcripts, typed
   text), what Orbi said (cut-off replies marked as such), and "you called tool X" / "X done/failed".
   A new session gets the instructions + this record, labelled as a record, not instructions, and "tools
   listed as called already ran: never call them again". The record is a **running summary** of the whole
   conversation (`gpt-5.4-mini`, updated in the background at quiet moments once ~1200 new characters
   piled up, 8 s time-out) + the latest lines word for word (at least 6, and every line the summary
   doesn't cover yet). No summary yet, or it failed: the raw newest ~4000 characters, as before.
2. **The outbox, same semantics.** A message counts as delivered once a response that started after it
   completes. Until then it stays in the outbox and is replayed into the new session. Same rule as on
   Gemini: if the answer had started, the question is held back and `index.ts` sends "continue from …".
3. **A tool result owed at the drop lands exactly once.** In the new session the call doesn't exist, so the
   link first re-creates the `function_call` item (same call id, same arguments, from what it saw), then
   the output, then asks for a reply. The tool is not run again (and the Ledger's idempotency keys would
   catch a re-run anyway).
4. **Stale audio isn't replayed.** Unconfirmed mic audio goes into the new session only if it was part of a
   turn (the user was talking, or a reply was in flight), not room noise the VAD ignored.
5. **Planned switch.** Sessions have an `expires_at`. Within 2 minutes of it, the link moves to a fresh
   session at the end of a reply instead of being cut off mid-sentence.

Measured on the real service (smoke test step 3): dropped the socket while `get_current_time` ran, sent
the result after: reconnected in ~0.5 s, the new session answered "It's 14:05, on Sunday, December 20,
2026", and the tool was called once.

**Weaker than Gemini's resumption, honestly:**
- The new session gets a text summary, not the real conversation: no audio, no tone, and tool results
  are only "done/failed" (their content is in what Orbi said about them, not the raw data: putting raw
  web/file text into the instructions would give injected text more authority).
- A drop keeps a ~120-word summary + the latest lines, not the conversation itself. Gemini restores the
  whole session (for ~2 hours).
- An app restart starts a blank conversation (the memory note still applies); Gemini resumes the last
  session from its saved handle.
- A reply that died before any of it was transcribed is re-asked, not continued.
- The user's transcript arrives after they finish speaking, not while, so the follow-up window logic
  sees speech a little later than with Gemini.
- No "proactive audio": Gemini could decide not to answer room chatter; on Azure only the instruction
  ("stay silent for anything else") does that.

## Trimming the live context

Azure keeps every item (audio, text, calls, outputs, screenshots) and bills every response on all of
them; it only truncates once the context is full. Prompt caching makes old items cheap (cached audio is
~1/80 of the price), but deleting an item re-bills everything after it once, uncached. So the link
(`planTrim`, run when a response completes) trims rarely and in one chunk:

- It tracks the items on the session (`conversation.item.added` / `.done`) with an estimated size: text
  ~4 characters a token, user audio ~10 tokens/s, Orbi's ~20 tokens/s (from transcripts), a screenshot ~1000.
- Screenshots older than the newest one are always deleted (`conversation.item.delete`): they sit near
  the end, so this is cheap, and a stale screen only misleads.
- Over ~12k estimated tokens it deletes bulky tool outputs (>400 tokens), then the oldest items, down to
  ~6k. A call and its output go together; a call still waiting for its result, and the newest 6 items,
  are never deleted. A delete error ("item already gone") is ignored.
- Backstop: `truncation: { type: 'retention_ratio', retention_ratio: 0.5 }`, so if the context does fill,
  Azure drops half at once instead of a little every turn (which would bust the cache every turn).
  Tested: Azure accepts `token_limits.post_instructions` too, but did not enforce it (600 set, context
  grew to 1566 with nothing dropped), so the budget is ours.

Measured on the real service: the old screenshot was deleted after the response that followed the newer
one (`conversation.item.deleted` came back), and the session accepted the truncation setting.

## Web search

The Responses API's `web_search` tool works on our `gpt-5.4-mini` deployment (tested). `reasoning.effort`
is `low`: with `none` it also searched, but answered "the latest India vs Australia ODI" with a 2023 match;
`low` found the 2026 one. Answers come with markdown citations even when told not to, so `spoken()`
strips them; the sources list is the cited pages, then the other pages it searched
(`include: web_search_call.action.sources`). The result is still `untrustedOutput` (caution mode).
Cost: ~8k input tokens per simple search, ~13-17k for one needing several queries, 4-10 s.

## Tests

- `link/resample.test.ts` (3): sizes, constant/ramp, chunked = whole.
- `link/azure.test.ts` (13, fake socket): schema conversion, call parsing, setup + queued audio,
  tool round trip with an image, one response at a time, cancelled calls not run, barge-in + truncate,
  background "started" + note held while the user talks, and reconnect: owed result re-created once,
  confirmed messages not re-sent, unanswered question re-sent / held back once the answer started,
  silence not replayed.
- `agent/azureText.test.ts` (3): request body, reading answers and sources, `spoken()`.
- `npm run smoke:azure`: the real service, from Node, with the app's real 72 tools and instructions.

Smoke results (2026-12-20):

| Step | Result |
|---|---|
| typed "What's the volume?" | `get_volume {}` → fake `{ level: 40 }` → "It's at 40, and it's not muted." |
| screenshot (solid red PNG) | `take_screenshot {}` → "Your screen is filled with solid red." |
| drop while a tool runs | reconnected, answered from the re-created call, tool called once |
| "make a short Word document" | `create_document` (background) → "I've started a background job…" → later "Your document is ready…" |
| Orbi's own voice fed back as mic audio (16 kHz → 24 kHz) | transcribed correctly, answered |
| Realtime total | in 73,882 tokens (58,205 cached, 56 audio, 388 image), out 1,351 (799 audio) |
| Text jobs (search, plan, 2 slides, 2 screen looks, PDF, memory) | 7 calls, in ~8.9k, out ~0.6k tokens |

**Not exercised** (no mic, speakers or screen where this was built): real speech from a microphone and
the room, echo during playback, barge-in timing by ear, the follow-up window, the phone bridge's audio,
long sessions reaching `expires_at`, and the `api-key` header on Electron's built-in WebSocket (tested on
Node 22.23; Electron 44 ships a newer Node with the same WebSocket). Test those in the app before relying on them.
