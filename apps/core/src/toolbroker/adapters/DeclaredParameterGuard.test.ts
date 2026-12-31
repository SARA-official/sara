import { describe, expect, it } from 'vitest'
import {
  auditQuery,
  declaredQueryParameters,
  resolveDeclaredOperation,
} from './DeclaredParameterGuard'

function operation(names: string[], overrides?: { method?: string; path?: string }) {
  return {
    method: overrides?.method ?? 'GET',
    path: overrides?.path ?? '/notes',
    operation_id: 'getNotes',
    schema_json: {
      parameters: names.map((name) => ({ in: 'query', name, type: 'string' })),
    },
  }
}

describe('declaredQueryParameters', () => {
  it('collects the query parameters the discovered operation declares', () => {
    expect(Array.from(declaredQueryParameters(operation(['limit', 'start']))!).sort()).toEqual([
      'limit',
      'start',
    ])
  })

  it('ignores parameters that are not in the query', () => {
    const withPathParameter = {
      method: 'GET',
      path: '/notes/{id}',
      schema_json: {
        parameters: [
          { in: 'path', name: 'id' },
          { in: 'header', name: 'x-api-version' },
          { in: 'query', name: 'limit' },
        ],
      },
    }
    expect(Array.from(declaredQueryParameters(withPathParameter)!)).toEqual(['limit'])
  })

  it('reports an unknown surface rather than an authoritative empty set', () => {
    // A thin discovery must never be read as "declares nothing", or every read loses its paging.
    expect(declaredQueryParameters({ method: 'GET', path: '/notes' })).toBeNull()
    expect(
      declaredQueryParameters({ method: 'GET', path: '/notes', schema_json: { parameters: [] } })
    ).toBeNull()
    expect(
      declaredQueryParameters({
        method: 'GET',
        path: '/notes/{id}',
        schema_json: { parameters: [{ in: 'path', name: 'id' }] },
      })
    ).toBeNull()
    expect(declaredQueryParameters(null)).toBeNull()
  })
})

describe('auditQuery', () => {
  it('names an undeclared key and leaves the declared ones alone', () => {
    // The measured Pipedrive case: GET /notes declares limit and start, never `search`.
    const audit = auditQuery(
      { limit: 10, start: 0, search: 'Nora' },
      operation(['limit', 'start', 'sort'])
    )

    expect(audit).toEqual({ undeclared: ['search'], unknown_surface: false })
  })

  it('reports nothing undeclared when the whole query is declared', () => {
    expect(auditQuery({ limit: 3, term: 'ORMAVO' }, operation(['limit', 'term']))).toEqual({
      undeclared: [],
      unknown_surface: false,
    })
  })

  it('falls back to an unknown surface when the discovery carries no parameter list', () => {
    expect(auditQuery({ limit: 3, search: 'Nora' }, { method: 'GET', path: '/notes' })).toEqual({
      undeclared: [],
      unknown_surface: true,
    })
  })
})

describe('resolveDeclaredOperation', () => {
  const operations = [
    operation(['limit', 'start'], { path: '/notes' }),
    operation(['include_fields'], { path: '/notes/{id}' }),
    operation(['limit'], { method: 'POST', path: '/notes' }),
  ]

  it('prefers the exact collection path over its own detail template', () => {
    const resolved = resolveDeclaredOperation(operations, { method: 'GET', path: '/notes' })
    expect(resolved?.path).toBe('/notes')
  })

  it('matches a detail request against the templated operation', () => {
    const resolved = resolveDeclaredOperation(operations, { method: 'GET', path: '/notes/306' })
    expect(resolved?.path).toBe('/notes/{id}')
  })

  it('never crosses methods, a trailing slash, or an unknown path', () => {
    expect(resolveDeclaredOperation(operations, { method: 'GET', path: '/notes/' })?.path).toBe(
      '/notes'
    )
    expect(resolveDeclaredOperation(operations, { method: 'PUT', path: '/notes' })).toBeNull()
    expect(resolveDeclaredOperation(operations, { method: 'GET', path: '/deals' })).toBeNull()
    expect(resolveDeclaredOperation([], { method: 'GET', path: '/notes' })).toBeNull()
  })
})
