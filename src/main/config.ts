// Settings for the AI connection. Two providers, picked by DREAMWALKER_AI (below):
//   gemini: auth from your gcloud login (Application Default Credentials), no key anywhere
//   azure:  Azure OpenAI with an API key, kept in .env (gitignored), never in this file
// Values chosen by measurement, see docs/research/latency-probe.md.

// .env next to the app (the Azure key lives there). Loaded first, because everything below reads
// process.env. No .env is fine: Gemini needs none. Already-set variables win over the file.
try {
  process.loadEnvFile()
} catch {}

export const AZURE = {
  endpoint: (process.env.AZURE_OPENAI_ENDPOINT ?? '').replace(/\/+$/, ''), // https://<resource>.openai.azure.com
  apiKey: process.env.AZURE_OPENAI_API_KEY ?? '',
  realtime: process.env.AZURE_REALTIME_DEPLOYMENT ?? 'gpt-realtime-2.1', // the voice (deployment name)
  text: process.env.AZURE_TEXT_DEPLOYMENT ?? 'gpt-5.4-mini', // documents, research, search, screen watch, memory
  voice: process.env.DREAMWALKER_AZURE_VOICE ?? 'marin', // light female voice; others: shimmer, coral, sage
  transcribe: process.env.AZURE_TRANSCRIBE_MODEL ?? 'whisper-1' // what the user said, as text
} as const

// azure | gemini. Default: Azure when its endpoint and key are set, else Gemini.
export const AI: 'azure' | 'gemini' =
  process.env.DREAMWALKER_AI === 'gemini' || process.env.DREAMWALKER_AI === 'azure'
    ? process.env.DREAMWALKER_AI
    : AZURE.endpoint && AZURE.apiKey
      ? 'azure'
      : 'gemini'
// Who the user's data goes to, for confirmations ("send it to ...") and the assistant's self-description.
export const AI_NAME = AI === 'azure' ? 'Azure OpenAI' : 'Google Gemini'

export const GEMINI = {
  project: process.env.DREAMWALKER_GCP_PROJECT ?? 'dreamwalker-softablitz',
  location: process.env.DREAMWALKER_GCP_LOCATION ?? 'us-central1', // no Live model in Asia regions
  model: process.env.DREAMWALKER_MODEL ?? 'gemini-3.8-live', // fallback: gemini-live-2.5-flash-native-audio
  voice: process.env.DREAMWALKER_VOICE ?? 'Aoede', // light female voice (Arnav's pick); others: Despina, Sulafat, Kore
  // web_search runs a separate, normal (non-live) Gemini call with Google Search grounding.
  // Verified to work on the 'global' location (docs/research/latency-probe.md).
  searchModel: process.env.DREAMWALKER_SEARCH_MODEL ?? 'gemini-3.5-flash',
  searchLocation: 'global'
} as const

// The phone remote (main/phoneBridge.ts). The relay is ours (relay/server.ts, on a small always-on VM).
// DW_RELAY=off switches it off (or points it at another relay); DW_PORT=0 switches the local server off.
export const REMOTE = {
  relay: process.env.DW_RELAY === 'off' ? null : process.env.DW_RELAY || 'https://34-171-9-175.sslip.io',
  localPort: process.env.DW_PORT === '0' ? null : Number(process.env.DW_PORT || 8787)
} as const

// Audio formats (raw 16-bit PCM, mono). Both providers speak at 24 kHz. The mic is 16 kHz (what Gemini
// and the wake word want); the Azure link resamples it to 24 kHz itself (link/resample.ts).
export const AUDIO = {
  outputSampleRate: 24_000, // what the model speaks at
  inputSampleRate: 16_000 // what the mic sends (slice 1b)
} as const

// Your ADC login file names Vigil as its "quota project", so Google would count our usage against
// Vigil's quota. Point it at our own project instead, for this process only.
process.env.GOOGLE_CLOUD_QUOTA_PROJECT ??= GEMINI.project
