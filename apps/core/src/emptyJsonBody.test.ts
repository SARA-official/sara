import Fastify from 'fastify'
import { describe, expect, it } from 'vitest'

// Mirrors the parser registered in server.ts: an empty `application/json` body is "no body".
function build() {
  const server = Fastify()
  const defaultJsonParser = server.getDefaultJsonParser('error', 'error')
  server.removeContentTypeParser('application/json')
  server.addContentTypeParser('application/json', { parseAs: 'string' }, (request, body, done) => {
    const text = typeof body === 'string' ? body : body.toString('utf8')
    if (text.trim() === '') {
      done(null, undefined)
      return
    }
    defaultJsonParser(request, text, done)
  })
  server.delete('/x', async (request) => ({ body: request.body ?? null }))
  server.post('/x', async (request) => ({ body: request.body ?? null }))
  return server
}

describe('empty application/json body', () => {
  it('accepts a DELETE with content-type json and no body', async () => {
    const res = await build().inject({
      method: 'DELETE',
      url: '/x',
      headers: { 'content-type': 'application/json' },
    })
    expect(res.statusCode).toBe(200)
    expect(res.json()).toEqual({ body: null })
  })
  it('still parses a JSON body', async () => {
    const res = await build().inject({ method: 'POST', url: '/x', payload: { a: 1 } })
    expect(res.json()).toEqual({ body: { a: 1 } })
  })
  it('still rejects invalid JSON and prototype poisoning with 400', async () => {
    const bad = await build().inject({
      method: 'POST',
      url: '/x',
      headers: { 'content-type': 'application/json' },
      payload: '{nope',
    })
    expect(bad.statusCode).toBe(400)
    const poison = await build().inject({
      method: 'POST',
      url: '/x',
      headers: { 'content-type': 'application/json' },
      payload: '{"__proto__":{"x":1}}',
    })
    expect(poison.statusCode).toBe(400)
  })
})
