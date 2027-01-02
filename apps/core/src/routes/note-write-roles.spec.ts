import Fastify from 'fastify'
import { beforeEach, expect, it, vi } from 'vitest'

const id = '00000000-0000-4000-8000-000000000003'
const calls = vi.hoisted(() => {
  const service: string[] = []
  const recording = (name: string) => new Proxy({}, { get: (_, method) => async () => { service.push(name + '.' + String(method)); return { id: 'n', notes: [], content: '' } } })
  return { service, recording }
})
vi.mock('../services/NoteService', () => ({ noteService: calls.recording('notes') }))
vi.mock('../services/NoteFolderService', () => ({ noteFolderService: calls.recording('folders') }))
vi.mock('../services/KnowledgeJobService', () => ({ getKnowledgeJobService: () => ({ enqueueEntityRefresh: async () => {} }) }))
vi.mock('../services/AIService', () => ({ createAIService: () => { throw new Error('MODEL_CALLED') } }))
vi.mock('../ai-runtime/workloads', () => ({ persistentAIWorkloadResolver: { resolve: async () => { calls.service.push('model'); throw new Error('none') } } }))
vi.mock('../middleware/request-context', () => ({ getRequestActorContext: () => ({ actorType: 'user', actorId: id }) }))
// The role comes from the test header; `requireAuth` itself is covered elsewhere.
vi.mock('../middleware/auth', () => ({ requireAuth: async (request: Record<string, unknown> & { headers: Record<string, string> }) => {
  Object.assign(request, { tenantId: id, tenantRole: request.headers['x-test-role'], user: { id } })
} }))

import { noteRoutes } from './notes'

/** Every route the file registers, so that a new one cannot be forgotten here. */
async function app() {
  const server = Fastify(), routes: { method: string; url: string }[] = []
  server.addHook('onRoute', route => { for (const method of [route.method].flat()) if (method !== 'HEAD') routes.push({ method, url: route.url }) })
  await server.register(noteRoutes)
  await server.ready()
  return { server, routes }
}
const address = (url: string) => url.replace(':version_number', '1').replace(/:\w+/g, id)
beforeEach(() => { calls.service.length = 0 })

it('refuses every change of a note, a folder or a link to a role that only reads, before anything is read or written', async () => {
  const { server, routes } = await app()
  const writes = routes.filter(route => route.method !== 'GET')
  expect(writes.length).toBeGreaterThanOrEqual(11)
  for (const role of ['viewer', '']) for (const { method, url } of writes) {
    const reply = await server.inject({ method: method as 'POST', url: address(url), headers: { 'x-test-role': role }, ...(method === 'DELETE' ? {} : { payload: {} }) })
    expect([method, url, reply.statusCode]).toEqual([method, url, 403])
    expect(reply.json()).toMatchObject({ code: 'FORBIDDEN' })
  }
  expect(calls.service).toEqual([])
})

it('lets the same role read, and a writing role change', async () => {
  const { server, routes } = await app()
  for (const { url } of routes.filter(route => route.method === 'GET'))
    expect([url, (await server.inject({ method: 'GET', url: address(url), headers: { 'x-test-role': 'viewer' } })).statusCode]).not.toEqual([url, 403])
  for (const role of ['user', 'admin']) {
    const reply = await server.inject({ method: 'POST', url: '/api/notes', headers: { 'x-test-role': role }, payload: { title: 'T' } })
    expect(reply.statusCode).toBe(201)
  }
  expect(calls.service.filter(name => name === 'notes.create')).toHaveLength(2)
})
