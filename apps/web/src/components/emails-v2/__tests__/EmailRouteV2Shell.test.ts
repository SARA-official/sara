import { describe, expect, it } from 'vitest'
import {
  getEmailDecisionPresentation,
  type EmailDecisionMachineState,
  type EmailDecisionPresentationKey,
} from '../EmailRouteV2Shell'

const DANGER = 'danger'
const WARNING = 'warning'
const INFO = 'info'
const NEUTRAL = 'neutral'
const SUCCESS = 'success'

describe('EmailRouteV2Shell decision presentation', () => {
  it.each<[EmailDecisionMachineState, EmailDecisionPresentationKey, string, string]>([
    [
      {
        takeoverStatus: 'suggested',
        routeDecision: 'suppress',
        importanceBand: 'high',
        urgencyBand: 'high',
      },
      'takeOver',
      'Übernehmen',
      DANGER,
    ],
    [
      { routeDecision: 'priority', importanceBand: 'high', urgencyBand: 'high' },
      'prioritize',
      'Bevorzugen',
      WARNING,
    ],
    [{ routeDecision: 'suppress', importanceBand: 'high' }, 'suppress', 'Ausblenden', NEUTRAL],
    [{ routeDecision: 'hold', urgencyBand: 'high' }, 'hold', 'Zurückstellen', SUCCESS],
    [{ importanceBand: 'high', urgencyBand: 'high' }, 'actNow', 'Jetzt handeln', DANGER],
    [{ importanceBand: 'high' }, 'important', 'Wichtig', INFO],
    [{ urgencyBand: 'high' }, 'urgent', 'Dringend', WARNING],
    [{ routeDecision: 'normal' }, 'review', 'Prüfen', SUCCESS],
  ])('maps machine fields to %s presentation', (state, key, label, tone) => {
    expect(getEmailDecisionPresentation(state)).toEqual({ key, label, tone })
  })

  it.each([
    {},
    { routeDecision: 'manual_review' },
    { routeDecision: 'future_route' },
    { takeoverStatus: 'deferred', importanceBand: 'normal', urgencyBand: 'normal' },
  ])('preserves the Review fallback for unmatched machine state %#', (state) => {
    expect(getEmailDecisionPresentation(state)).toEqual({
      key: 'review',
      label: 'Prüfen',
      tone: SUCCESS,
    })
  })
})
