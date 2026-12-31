import { describe, expect, it } from 'vitest'
import { projectionRequestFromFieldParams } from '@/features/boards/TaskQueryPreviewScreen'

const TITLE = '11111111-1111-4111-8111-111111111111'

describe('projectionRequestFromFieldParams', () => {
  it('keeps the legacy request without field params and refuses malformed refs', () => {
    expect(projectionRequestFromFieldParams([])).toEqual({ state: 'legacy' })
    expect(projectionRequestFromFieldParams([`object:${TITLE}`])).toEqual({
      state: 'projected',
      projection: { row_mode: 'projected', fields: [{ scope: 'object', field_id: TITLE }] },
    })
    expect(projectionRequestFromFieldParams(['title'])).toEqual({ state: 'invalid' })
    expect(projectionRequestFromFieldParams([`record:${TITLE}`])).toEqual({ state: 'invalid' })
    expect(projectionRequestFromFieldParams([`object:${TITLE}`, `object:${TITLE}`])).toEqual({
      state: 'invalid',
    })
  })
})
