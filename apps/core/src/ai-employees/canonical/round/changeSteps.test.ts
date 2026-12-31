import { expect, it } from 'vitest'
import { occError } from '../tools/executor/errors'
import { changeSteps } from './changeSteps'

const names = ['crm_contact_update', 'crm_contact_enrich_from_mail'], saved = { result: '{"status":"updated"}', status: 'success' }
const stale = { result: occError('This contact was changed after this chat last showed it. Nothing was changed. Read the record first, then change it.'), status: 'error' }

it('never says that nothing was changed when an earlier part is saved', () => {
  const partly = JSON.parse(changeSteps(names, [saved, stale]))
  expect(partly).toMatchObject({ status: 'error', error_code: 'DATA_CHANGE_PARTIALLY_SAVED', saved: names.slice(0, 1), not_saved: names.slice(1) })
  expect(JSON.parse(partly.results[1].result).message).toBe('This contact was changed after this chat last showed it. This part was not changed. Already saved from the same change: crm_contact_update. Read the record first, then change it.')
  // The first part failed, so the sentence is true, and the second never ran.
  const none = JSON.parse(changeSteps(names, [stale]))
  expect(none).toMatchObject({ saved: [], not_saved: names, results: [{ command: names[0], result: stale.result }] })
})

it('names every part of a change that is saved', () => {
  expect(JSON.parse(changeSteps(names, [saved, saved]))).toEqual({ operation: 'data.change', status: 'success', saved: names, not_saved: [], results: names.map(command => ({ command, result: saved.result })) })
})
