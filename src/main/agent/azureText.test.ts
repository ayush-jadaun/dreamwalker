import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { readResponse, responsesBody, spoken } from './azureText.ts'

describe('Azure text calls (Responses API)', () => {
  it('builds the request: files first (PDF as a file, images as images), then the prompt', () => {
    const body = responsesBody({
      prompt: 'What is it?',
      instructions: 'Be brief.',
      files: [
        { mimeType: 'application/pdf', data: 'UERG' },
        { mimeType: 'image/png', data: 'iVBO' }
      ],
      schema: { name: 'x', schema: { type: 'object' } },
      webSearch: true
    }) as any
    const content = body.input[0].content
    assert.deepEqual(content.map((c: any) => c.type), ['input_file', 'input_image', 'input_text'])
    assert.equal(content[0].file_data, 'data:application/pdf;base64,UERG')
    assert.equal(content[1].image_url, 'data:image/png;base64,iVBO')
    assert.equal(body.instructions, 'Be brief.')
    assert.deepEqual(body.tools, [{ type: 'web_search' }])
    assert.deepEqual(body.include, ['web_search_call.action.sources'])
    assert.equal(body.text.format.type, 'json_schema')
    assert.equal(body.text.format.strict, true)
    assert.deepEqual(body.reasoning, { effort: 'none' }, "the quickest by default ('minimal' is refused by gpt-5.4-mini)")
    assert.equal(body.store, false)
  })

  it('reads the answer text and the cited pages (each once), skipping search and reasoning items', () => {
    const answer = readResponse({
      output: [
        { type: 'web_search_call', action: { sources: [{ url: 'https://ndtv.com/w' }, { url: 'https://www.imd.gov.in/x' }] } },
        { type: 'reasoning' },
        {
          type: 'message',
          content: [
            {
              type: 'output_text',
              text: ' Delhi is hazy, 18°C. ',
              annotations: [
                { type: 'url_citation', title: 'NDTV', url: 'https://ndtv.com/w' },
                { type: 'url_citation', title: 'NDTV again', url: 'https://ndtv.com/w' },
                { type: 'file_citation' }
              ]
            }
          ]
        }
      ],
      usage: { input_tokens: 8153, output_tokens: 107 }
    })
    assert.equal(answer.text, 'Delhi is hazy, 18°C.')
    assert.deepEqual(answer.sources, [
      { title: 'NDTV', url: 'https://ndtv.com/w' },
      { title: 'imd.gov.in', url: 'https://www.imd.gov.in/x' }
    ])
    assert.deepEqual(answer.usage, { input: 8153, output: 107 })
  })

  it('makes a search answer speakable: no markdown links, citations or bold', () => {
    assert.equal(
      spoken('Delhi is **hazy**, 10–22°C. ([ndtv.com](https://www.ndtv.com/weather)) See [IMD](https://mausam.imd.gov.in).'),
      'Delhi is hazy, 10–22°C. See IMD.'
    )
  })
})

it('firstJson: two objects in a row, braces inside strings', async () => {
  const { firstJson } = await import('./azureText.ts')
  assert.deepEqual(firstJson('{"a":1}{"a":2}'), { a: 1 })
  assert.deepEqual(firstJson('{"t":"x } { \\" y"} trailing'), { t: 'x } { " y' })
  assert.deepEqual(firstJson('{"a":[1,{"b":2}]}'), { a: [1, { b: 2 }] })
})
