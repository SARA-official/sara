import { describe, expect, it } from 'vitest'
import {
  IMPORT_TARGETS,
  importFailure,
  importFieldValues,
  importMessage,
  importTargetOptions,
  previewTargets,
  isMultiTarget,
} from './review-model'

describe('C036 import mapping model', () => {
  it('offers every field Core accepts, plus one a newer Core already set', () => {
    expect(IMPORT_TARGETS).toHaveLength(13)
    expect(importTargetOptions({ A: 'first_name', B: 'salutation' })).toEqual([
      ...IMPORT_TARGETS,
      'salutation',
    ])
    expect(isMultiTarget('email')).toBe(true)
    expect(isMultiTarget('organization')).toBe(false)
  })

  it('shows a column per mapped field, in Core’s order, and only for mapped ones', () => {
    expect(previewTargets({ A: 'notes', B: 'email', C: 'first_name', D: 'own_field' })).toEqual([
      'first_name',
      'email',
      'notes',
      'own_field',
    ])
    expect(previewTargets(undefined)).toEqual([])
  })

  it('keeps every address and number of a row, first one first', () => {
    const fields = {
      first_name: 'Ada',
      email: 'ada@work.test',
      email_3: 'ada@third.test',
      email_2: 'ada@home.test',
      phone: '+43 1',
    }
    expect(importFieldValues(fields, 'email')).toEqual([
      'ada@work.test',
      'ada@home.test',
      'ada@third.test',
    ])
    expect(importFieldValues(fields, 'phone')).toEqual(['+43 1'])
    expect(importFieldValues(fields, 'notes')).toEqual([])
  })

  it('names a rejected LinkedIn address like Core’s other row errors', () => {
    expect(importMessage('Invalid LinkedIn URL')).toEqual({ key: 'invalidLinkedin' })
    expect(importMessage('Something Core added later')).toBeNull()
  })

  it('turns every refusal into the sentence it earns, and keeps an unknown one verbatim', () => {
    expect(
      importFailure(
        {
          status: 400,
          code: 'IMPORT_FILE_UNREADABLE',
          detail: 'Unexpected quote at line 7',
          body: { error: { reason: 'csv_syntax', line: 7 } },
        },
        'uploadFailed'
      )
    ).toEqual({ key: 'csvSyntax', values: { line: 7 } })
    expect(
      importFailure(
        { status: 400, code: 'IMPORT_FILE_UNREADABLE', body: { error: { reason: 'file_size' } } },
        'uploadFailed'
      )
    ).toEqual({ key: 'fileSize' })
    expect(
      importFailure({ status: 400, code: 'IMPORT_MAPPING_DUPLICATE' }, 'previewFailed')
    ).toEqual({ key: 'mappingDuplicate' })
    expect(importFailure({ status: 409, code: 'IMPORT_JOB_CLAIMED' }, 'confirmFailed')).toEqual({
      key: 'jobChanged',
    })
    expect(importFailure({ status: 404 }, 'confirmFailed')).toEqual({ key: 'jobMissing' })
    expect(importFailure({ status: 413 }, 'uploadFailed')).toEqual({ key: 'tooLarge' })
    expect(importFailure({ status: 403 }, 'uploadFailed')).toEqual({ key: 'forbidden' })
    // A 400 Core did not code: its own sentence, never a vague one.
    expect(importFailure({ status: 400, detail: 'Use a CSV or vCard file' }, 'uploadFailed')).toEqual(
      { key: 'fileUnreadable', values: { detail: 'Use a CSV or vCard file' } }
    )
    expect(importFailure({ status: 500 }, 'confirmFailed')).toEqual({ key: 'confirmFailed' })
  })
})
