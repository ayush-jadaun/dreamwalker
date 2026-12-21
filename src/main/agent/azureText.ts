// One normal (non-live) call to Azure OpenAI's Responses API, for the text jobs that use Gemini Flash
// on the Gemini side: writing documents, planning research, web search, reading a PDF or image,
// judging a screenshot, summarising memory. The model is the AZURE_TEXT_DEPLOYMENT (config.ts).
//
// Plain fetch, no SDK: it is one POST. Errors carry the HTTP status ("Azure 429: ..."), so retryBusy
// (agent/retry.ts) retries a busy service like it does for Gemini.

import { AZURE } from '../config.ts'

export interface AzureAsk {
  prompt: string
  instructions?: string // the system prompt
  files?: { mimeType: string; data: string }[] // base64: images (png/jpeg/webp) or a PDF
  schema?: { name: string; schema: object } // JSON out, strictly in this shape
  // How long it may think. 'none' = the quickest (Gemini's MINIMAL); 'low' for better prose.
  effort?: 'none' | 'low'
  maxTokens?: number
  webSearch?: boolean // let it search the web (the Responses API's own web_search tool)
}

export interface AzureAnswer {
  text: string
  sources: { title: string; url: string }[] // the pages a web search answer cites
  usage: { input: number; output: number }
}

// The request body (pure, tested).
export function responsesBody(a: AzureAsk): Record<string, unknown> {
  const files = (a.files ?? []).map((f) =>
    f.mimeType === 'application/pdf'
      ? { type: 'input_file', filename: 'document.pdf', file_data: `data:${f.mimeType};base64,${f.data}` }
      : { type: 'input_image', image_url: `data:${f.mimeType};base64,${f.data}` }
  )
  return {
    model: AZURE.text,
    input: [{ role: 'user', content: [...files, { type: 'input_text', text: a.prompt }] }],
    ...(a.instructions ? { instructions: a.instructions } : {}),
    reasoning: { effort: a.effort ?? 'none' },
    ...(a.maxTokens ? { max_output_tokens: a.maxTokens } : {}),
    // The pages it searched come back too: an answer often cites none of them inline.
    ...(a.webSearch ? { tools: [{ type: 'web_search' }], include: ['web_search_call.action.sources'] } : {}),
    ...(a.schema ? { text: { format: { type: 'json_schema', name: a.schema.name, schema: a.schema.schema, strict: true } } } : {}),
    store: false // nothing kept on Azure's side
  }
}

interface ResponsesJson {
  output?: { type?: string; action?: { sources?: { url?: string }[] }; content?: { type?: string; text?: string; annotations?: { type?: string; title?: string; url?: string }[] }[] }[]
  usage?: { input_tokens?: number; output_tokens?: number }
}

// The answer's text and cited pages (pure, tested).
export function readResponse(json: ResponsesJson): AzureAnswer {
  const parts = (json.output ?? []).filter((o) => o.type === 'message').flatMap((o) => o.content ?? []).filter((c) => c.type === 'output_text')
  const seen = new Set<string>()
  // Cited pages first (they have titles), then the other pages the search read.
  const cited = parts.flatMap((c) => c.annotations ?? []).filter((n) => n.type === 'url_citation')
  const searched = (json.output ?? []).flatMap((o) => (o.type === 'web_search_call' ? (o.action?.sources ?? []) : []))
  const sources = [...cited, ...searched]
    .filter((n) => n.url && !seen.has(n.url) && seen.add(n.url))
    .map((n) => ({ title: ('title' in n && typeof n.title === 'string' && n.title) || hostOf(n.url!), url: n.url! }))
    .slice(0, 5)
  return {
    text: parts.map((c) => c.text ?? '').join('').trim(),
    sources,
    usage: { input: json.usage?.input_tokens ?? 0, output: json.usage?.output_tokens ?? 0 }
  }
}

export async function azureAsk(a: AzureAsk): Promise<AzureAnswer> {
  if (!AZURE.endpoint || !AZURE.apiKey) throw new Error('Azure OpenAI is not set up: AZURE_OPENAI_ENDPOINT and AZURE_OPENAI_API_KEY in .env')
  const r = await fetch(`${AZURE.endpoint}/openai/v1/responses`, {
    method: 'POST',
    headers: { 'api-key': AZURE.apiKey, 'content-type': 'application/json' },
    body: JSON.stringify(responsesBody(a))
  })
  const json = (await r.json().catch(() => ({}))) as ResponsesJson & { error?: { message?: string } }
  if (!r.ok) throw new Error(`Azure ${r.status}: ${json.error?.message ?? r.statusText}`)
  return readResponse(json)
}

const hostOf = (url: string): string => {
  try {
    return new URL(url).hostname.replace(/^www\./, '')
  } catch {
    return url
  }
}

// The same, parsed as JSON (for calls with a schema).
export async function azureJson<T>(a: AzureAsk): Promise<T> {
  const { text } = await azureAsk(a)
  return firstJson(text || '{}') as T
}

/** The first complete JSON object in the text. The model sometimes sends two in a row, even with a strict schema
 *  ("Unexpected non-whitespace character after JSON", the browser agent, 2026-12-21). */
export function firstJson(text: string): unknown {
  try {
    return JSON.parse(text)
  } catch (err) {
    const start = text.indexOf('{')
    if (start < 0) throw err
    let depth = 0
    let inString = false
    for (let i = start; i < text.length; i++) {
      const c = text[i]
      if (inString) {
        if (c === '\\') i++
        else if (c === '"') inString = false
      } else if (c === '"') inString = true
      else if (c === '{') depth++
      else if (c === '}' && --depth === 0) return JSON.parse(text.slice(start, i + 1))
    }
    throw err
  }
}

// A web search answer, for reading aloud. It still adds "([site.com](https://...))" citations and
// **bold** now and then, even when told not to.
export const spoken = (text: string): string =>
  text
    .replace(/\s*\(\[[^\]]*\]\([^)]*\)\)/g, '')
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/\*\*/g, '')
    .trim()
