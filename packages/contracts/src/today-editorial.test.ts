import { describe, expect, it } from 'vitest'
import { z } from 'zod'
import { todayEditorialSchema, todayEditorialRunSchema, type TodayEditorial, type TodayEditorialRun } from './today'

// Synthetic KNOWN-GOOD/BAD carriers matching the v6 shape, without owner data.
const KNOWN_GOOD: TodayEditorial = {
  greeting: {text:'Guten Morgen, Alex. Du hast heute eine Entscheidung vor dir. 🙂', source_refs:[1]},
  calendar_judgments: [{event_sources:[2,3], is_personal_conflict:false}],
  matters:[{matter_key:'choice', section:'decision', title:'Teilnahme entscheiden', summary:'Die Anmeldung ist offen.',
    why_shown:'Die Anmeldefrist endet morgen.', expected_action:'decide', action_text:'Entscheide über die Teilnahme.',
    deadline:'morgen', urgency:'normal', importance:'normal', source_refs:[1],
    items:[{source_ref:1, role:null}], options:[{label:'Teilnehmen', action_kind:'choose'}]}],
  history:[{source_refs:[4],reason_code:'past'}],
}
const RUN: TodayEditorialRun = {id:'run', input_hash:'hash', started_at:'2026-11-10T07:45:00Z', finished_at:null,
  state:'running', trigger:'schedule', model:null, thinking:null, duration_ms:0, input_counts:{}, output_counts:{},
  tokens:{input:0,output:0,cache:0,fresh:0}, cost_usd:0, discarded_refs:0, discarded_matters:0,
  guards:[],limitations:[],backoff_until:null}

describe('System C v6 contracts', () => {
  it('round-trips KNOWN-GOOD and run metadata as plain JSON Schema', () => {
    expect(todayEditorialSchema.parse(KNOWN_GOOD)).toEqual(KNOWN_GOOD)
    expect(todayEditorialRunSchema.parse(RUN)).toEqual(RUN)
    expect(() => z.toJSONSchema(todayEditorialSchema)).not.toThrow()
    expect(() => z.toJSONSchema(todayEditorialRunSchema)).not.toThrow()
  })
  it('accepts producer-defined option kinds for the source guard to verify', () => {
    const option = { label: 'Go', action_kind: 'execute' }
    const input = { ...KNOWN_GOOD, matters: [{ ...KNOWN_GOOD.matters[0], options: [option] }] }
    expect(todayEditorialSchema.parse(input)).toEqual(input)
  })
  it.each([
    {...KNOWN_GOOD, history:[{source_refs:[4],reason_code:'free text'}]},
    {...KNOWN_GOOD, matters:[{...KNOWN_GOOD.matters[0],expected_action:'invent'}]},
    {...KNOWN_GOOD, matters:[{...KNOWN_GOOD.matters[0],options:[{label:'Go',action_kind:''}]}]},
    {...KNOWN_GOOD, matters:[{...KNOWN_GOOD.matters[0],items:[{source_ref:'1',role:null}]}]},
    {...KNOWN_GOOD, matters:[{...KNOWN_GOOD.matters[0],items:[{source_ref:1,role:null,title:'Model-retyped title'}]}]},
  ])('rejects structurally KNOWN-BAD output', bad => {
    expect(todayEditorialSchema.safeParse(bad).success).toBe(false)
  })
})
