import { describe, expect, it } from 'vitest'
import { buildCompanionPageContext } from './companion-page-context'

const ID = '11111111-1111-4111-8111-111111111111'

function context(path: string, query = '') {
  return buildCompanionPageContext(path, new URLSearchParams(query), 'Bereich', 'Seite')
}

describe('buildCompanionPageContext', () => {
  it.each([
    ['/contacts', 'contact'],
    ['/companies', 'company'],
    ['/projects', 'project'],
    ['/tasks', 'task'],
  ] as const)('maps %s detail routes to their object', (base, type) => {
    expect(context(`${base}/${ID}`).object).toEqual({ type, id: ID })
  })

  it('uses the selected email message query parameter', () => {
    expect(context('/emails', `message=${ID}`).object).toEqual({ type: 'email_message', id: ID })
  })

  it('uses the selected calendar event query parameter', () => {
    expect(context('/calendar', `event=${ID}`).object).toEqual({ type: 'calendar_event', id: ID })
  })

  it('keeps root context to its area and title', () => {
    expect(context('/')).toEqual({ path: '/', area_label: 'Bereich', page_title: 'Seite' })
  })

  it('keeps unknown and non-detail routes to their area and title', () => {
    expect(context('/contacts/new')).toEqual({ path: '/contacts/new', area_label: 'Bereich', page_title: 'Seite' })
    expect(context('/elsewhere/thing')).toEqual({ path: '/elsewhere/thing', area_label: 'Bereich', page_title: 'Seite' })
  })

  it('does not treat malformed identifiers as objects', () => {
    expect(context('/tasks/not-a-uuid').object).toBeUndefined()
    expect(context('/emails', 'message=not-a-uuid').object).toBeUndefined()
  })
})
