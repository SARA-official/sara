import { describe, expect, it, vi } from 'vitest'
import { z } from 'zod'
import { repairToolArgumentsJson } from './ToolArgumentJsonRepair'
import { createHash } from 'node:crypto'

const schema = z.object({ text: z.string(), rows: z.array(z.string()).optional() }).strict()
const validate = (value: unknown) => schema.safeParse(value).success
describe('schema-proven tool argument JSON syntax repair', () => {
  it.each([
    ['{"text":"say "hello" now"}', { text: 'say "hello" now' }, 'unescaped_quote'],
    ['{"text":"first\nsecond\tthird"}', { text: 'first\nsecond\tthird' }, 'unescaped_control_character'],
    ['{"text":"original", "rows":["one","two",],}', { text: 'original', rows: ['one', 'two'] }, 'trailing_comma'],
    ['{"text":"original", "rows":["one","two"', { text: 'original', rows: ['one', 'two'] }, 'unclosed_brackets'],
  ])('repairs syntax without changing authored values: %s', (raw, expected, kind) => {
    expect(repairToolArgumentsJson(raw as string, validate)).toMatchObject({ value: expected, kinds: [kind] })
  })
  it.each([
    '{"text":"unfinished', '{"text":', '{"text":"complete",', '{"text":"x","rows":["one",',
    '{"text":tru}', '{"text":"bad\\q"}', '{"text":"x"} extra', '{"text":"a","text":"b",}',
    '{text:"x"}', "{'text':'x'}", '{"text":"x" /*comment*/}', '{"text":"a","extra":"keep",}',
    '{"rows":["missing required text",]}', '{"text":7,}', '{"text":"x","rows":["one",,]}',
    '{"text":"ambiguous "quote"}',
    '{"text":"original","rows":[',
  ])('rejects missing values, ambiguity and schema failures: %s', raw => {
    expect(repairToolArgumentsJson(raw, validate)).toBeNull()
  })
  it('never repairs already valid JSON or drops a bound-exceeding tail', () => {
    const check = vi.fn(validate)
    expect(repairToolArgumentsJson('{"text":"valid"}', check)).toBeNull()
    expect(repairToolArgumentsJson('{"text":"' + 'x'.repeat(65536) + '",}', check)).toBeNull()
    expect(check).not.toHaveBeenCalled()
  })
})

describe('German low opening quotes with unescaped straight closers', () => {
  const contract = z.object({ t: z.string() }).strict()
  const check = (value: unknown) => contract.safeParse(value).success

  it.each<[string, number]>([
    ['Fragen „Wann soll es losgehen?" (Start) und „Wie läuft das", fragte das Team. Hinweise ' +
      '„Datei / Ordner (alt)" (Pfad), „Stand 1.2", offen, „Ergebnis der gemeinsamen Besprechung", später, ' +
      '„Stand: Entwurf 1.3", heute.', 6],
    ['Info „Ordner / Archiv." heute, „Team A" (intern), „Stand: erster Entwurf" (offen), ' +
      '„Version 1.2" (alt), „Stand: Version 1.3" (neu) und "intern bestätigt.', 0],
    ['Hinweis „Archiv (alt)" (Ordner), „Version 1.2", heute, „Stand: Version 1.3", morgen.', 3],
    ['Übersicht „Liste - mit *Sternen* -", heute, „Version 1.2" bleibt, „Vor-Ort" steht fest, ' +
      '„Version 1.3", später, „Liste - A/B -", Büro.', 5],
    ['Eintrag „Team arbeitet heute" weiter, „Treffen ist fertig", Version 1.2, „Büro&Team plant" Ort: Büro, ' +
      '„Stand: offen - bitte prüfen" Datum: Montag.', 4],
    ['Bericht „Plan steht fest" heute, „Ordner (alt)" hier, „Stand: Plan steht" fest, „noch offen" bleibt, ' +
      '„Büro&Team plant" Ort: Büro, „Stand: offen - bitte prüfen" Datum: Montag.', 0],
    ['Fragen „Stand: Ort A: Büro" heute, „Zeit, Ort und Ziel: Womit beginnen?" (Termin), „Plan: Ort B: Lager", ' +
      'morgen, „Früh-Schicht", Montag, „Heute, später, dann … vor-Ort", offen, „Alle Angaben stehen in der Liste", ' +
      'danach, „Vor-Ort", Büro, „Hin-und-zurück", weiter, „A/B (Plan) bleibt heute offen", langsam, ' +
      '„Heute, morgen und dann … nächste Woche", Start, „Das ganze Team wartet", später, „Der Termin steht". Ende.', 12],
    ['Meldung „Zugang gesperrt", seit Montag.', 1],
  ])('reconstructs one value from measured quote shapes: %s', (expected, repairCount) => {
    const raw = '{"t":"' + expected + '"}'
    const result = repairToolArgumentsJson(raw, check)
    expect(result).toMatchObject({ value: { t: expected }, candidateCount: 1, validCandidateCount: 1 })
    expect(result?.appliedEdits.filter(edit => edit.kind === 'unescaped_quote_closing_low_quote')).toHaveLength(repairCount)
  })

  it('records the inserted escape at the original quote', () => {
    const raw = '{"t":"Termin „Team Meeting" steht falsch."}'
    expect(repairToolArgumentsJson(raw, check)).toMatchObject({
      value: { t: 'Termin „Team Meeting" steht falsch.' },
      kinds: ['unescaped_quote_closing_low_quote'],
      appliedEdits: [{ kind: 'unescaped_quote_closing_low_quote', offset: raw.indexOf('" steht'),
        offsetUnit: 'utf16_code_unit', inserted: '\\' }],
    })
  })

  it('retains the existing option for an isolated unescaped quote', () => {
    const raw = '{"t":"Meldung "offen steht."}'
    expect(repairToolArgumentsJson(raw, check, { allowMixedEscapedQuotes: true })).toMatchObject({
      value: { t: 'Meldung "offen steht.' }, kinds: ['unescaped_quote'],
    })
    expect(repairToolArgumentsJson('{"t":"„richtig“ und "offen steht."}', check)).toBeNull()
  })

  it('rejects different schema-valid values from the two interpretations', () => {
    const raw = '{"entries":["„outer „inner", 1, "tail"],}'
    const entries = z.object({ entries: z.array(z.union([z.string(), z.number()])) }).strict()
    const checkBoth = vi.fn((value: unknown) => entries.safeParse(value).success)
    expect(repairToolArgumentsJson(raw, checkBoth)).toBeNull()
    expect(checkBoth.mock.calls).toHaveLength(2)
    expect(checkBoth.mock.calls.map(([value]) => value)).toEqual(expect.arrayContaining([
      { entries: ['„outer „inner', 1, 'tail'] },
      { entries: ['„outer „inner", 1, "tail'] },
    ]))
  })

  it('preserves string ends before the closing brace or another authored value', () => {
    const raw = '{"t":"„x"}'
    expect(JSON.parse(raw)).toEqual({ t: '„x' })
    expect(repairToolArgumentsJson(raw, check)).toBeNull()
    const nextValue = z.object({ t: z.string(), note: z.string() }).strict()
    expect(repairToolArgumentsJson('{"t":"„x", "note":"one",}', value => nextValue.safeParse(value).success))
      .toMatchObject({ value: { t: '„x', note: 'one' }, kinds: ['trailing_comma'] })
  })
})

describe('1.65 opt-in string entries quote syntax', () => {
  const options = { commaClosesOnlyBeforeValue: true, allowMixedEscapedQuotes: true }
  const valid = (value: Record<string, unknown>) => Array.isArray(value.entries)
  it('keeps a quoted comma inside content and accepts mixed escaped closing quotes only on opt-in', () => {
    const raw = '{"entries":[{"value":"TEST "hello", then "goodbye\\"."}]}'
    expect(repairToolArgumentsJson(raw, valid)).toBeNull()
    expect(repairToolArgumentsJson(raw, valid, options)?.value).toEqual({ entries: [{ value: 'TEST "hello", then "goodbye".' }] })
  })
  it.each(['"next"', '{"value":"next"}', '["next"]'])('a comma still closes before an authored value start %s', next => {
    const raw = '{"entries":["TEST "hello" now",' + next + ']}'
    expect(repairToolArgumentsJson(raw, valid, options)?.value).toEqual({ entries: ['TEST "hello" now', JSON.parse(next)] })
  })
  it('does not invent an unfinished content suffix with either option', () => {
    expect(repairToolArgumentsJson('{"entries":[{"value":"TEST unfinished', valid, options)).toBeNull()
  })
})

describe('schema-proven missing closer before a trailing optional root field', () => {
  const contract = z.object({
    spec: z.object({ text: z.string(), rows: z.array(z.string()).optional() }).strict(),
    status_message: z.string().optional(),
    note: z.string().optional(),
  }).strict()
  const options = { optionalRootFields: ['status_message', 'note'] }
  const check = (value: unknown) => contract.safeParse(value).success

  it('recovers the existing R95 structure with one inserted closer and a complete audit', () => {
    const raw = '{"spec":{"text":"TEST untouched \\"quote\\" and ä","rows":["first","second"],"status_message":"TEST activity","note":"TEST note"}'
    const actual = repairToolArgumentsJson(raw, check, options)
    expect(actual?.value).toEqual({ spec: { text: 'TEST untouched "quote" and ä', rows: ['first', 'second'] },
      status_message: 'TEST activity', note: 'TEST note' })
    expect(actual).toMatchObject({
      originalArgsHash: createHash('sha256').update(raw).digest('hex'), candidateCount: 3, validCandidateCount: 1,
      kinds: ['missing_closer_before_optional_root_field'],
      appliedEdits: [{ kind: 'missing_closer_before_optional_root_field',
        offset: raw.indexOf(',"status_message"'), offsetUnit: 'utf16_code_unit', inserted: '}' }],
    })
    expect(JSON.stringify(actual?.appliedEdits)).not.toContain('TEST')
  })

  it('accepts a missing array closer only where the same root contract proves its placement', () => {
    const raw = '{"rows":["first","second","status_message":"TEST activity"}'
    const arrayContract = z.object({ rows: z.array(z.string()), status_message: z.string().optional() }).strict()
    expect(repairToolArgumentsJson(raw, value => arrayContract.safeParse(value).success, options)).toMatchObject({
      value: { rows: ['first', 'second'], status_message: 'TEST activity' },
      appliedEdits: [{ inserted: ']', offset: raw.indexOf(',"status_message"') }],
    })
  })

  it('validates every interpretation and fails closed when more than one different result passes', () => {
    const raw = '{"spec":{"text":"original","status_message":"TEST activity"}'
    const checkBoth = vi.fn((value: Record<string, unknown>) => typeof value.spec === 'object')
    expect(repairToolArgumentsJson(raw, checkBoth, options)).toBeNull()
    expect(checkBoth).toHaveBeenCalledTimes(2)
    expect(checkBoth.mock.calls.map(([value]) => Object.hasOwn(value, 'status_message'))).toEqual([false, true])
  })

  it.each([
    ['unoffered field', '{"spec":{"text":"original","status_message":"TEST activity"}', {}],
    ['required root field not authorized by optional list', '{"spec":{"text":"original","required":"TEST activity"}', options],
    ['arbitrary deeper scope', '{"spec":{"nested":{"text":"original","status_message":"TEST activity"}', options],
    ['duplicate field', '{"status_message":"one","spec":{"text":"original","status_message":"two"}', options],
    ['empty invented container', '{"spec":{,"status_message":"TEST activity"}', options],
    ['unfinished string', '{"spec":{"text":"unfinished status_message', options],
    ['bad string escape', '{"spec":{"text":"bad\\q","status_message":"TEST activity"}', options],
    ['unclosed optional value', '{"spec":{"text":"original","status_message":"TEST unfinished', options],
    ['unknown tail', '{"spec":{"text":"original","status_message":"TEST activity"} extra', options],
  ])('rejects unsafe or unauthorized promotion: %s', (_label, raw, candidateOptions) => {
    expect(repairToolArgumentsJson(raw as string, check, candidateOptions as typeof options)).toBeNull()
  })

  it('does not inspect commas or escaped property-looking text inside strings', () => {
    const raw = '{"spec":{"text":"TEST \\"status_message\\": \\"quoted, field\\""},"status_message":"TEST activity"}'
    const callback = vi.fn(check)
    expect(repairToolArgumentsJson(raw, callback, options)).toBeNull()
    expect(callback).not.toHaveBeenCalled()
  })
})
