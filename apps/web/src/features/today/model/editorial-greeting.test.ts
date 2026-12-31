import { describe, expect, it } from 'vitest'

import { resolveEditorialHead, splitEditorialGreeting } from './editorial-greeting'

describe('splitEditorialGreeting', () => {
  it('uses the short greeting as the heading and the rest of the text as the intro', () => {
    expect(splitEditorialGreeting('Guten Morgen Fabian! Heute wartet der M&P Marketing JF von 11:30 bis 14:00. Der Rest ist sortiert.')).toEqual({
      title: 'Guten Morgen Fabian!',
      intro: 'Heute wartet der M&P Marketing JF von 11:30 bis 14:00. Der Rest ist sortiert.',
    })
  })
  it('cuts a long first sentence at its first comma, the rest leads the intro', () => {
    expect(splitEditorialGreeting("Servus Fabian, heute wird's sportlich: Um 16:00 steht der Termin. Der Rest ist ruhig.", { splitAtSeparator: true })).toEqual({
      title: 'Servus Fabian,',
      intro: "heute wird's sportlich: Um 16:00 steht der Termin. Der Rest ist ruhig.",
    })
  })
  it('cuts at a colon or a spaced dash', () => {
    expect(splitEditorialGreeting('Hallo Fabian: heute ist viel los.', { splitAtSeparator: true })).toEqual({ title: 'Hallo Fabian:', intro: 'heute ist viel los.' })
    expect(splitEditorialGreeting('Moin Fabian - die Übersicht ist bereit.', { splitAtSeparator: true })).toEqual({ title: 'Moin Fabian', intro: 'die Übersicht ist bereit.' })
  })
  it('preserves an emoji between sentences in the intro', () => {
    expect(splitEditorialGreeting('Moin Fabian, die Übersicht ist bereit. 🫠 Die Rechnung ist morgen fällig.', { splitAtSeparator: true })).toEqual({
      title: 'Moin Fabian,',
      intro: 'die Übersicht ist bereit. 🫠 Die Rechnung ist morgen fällig.',
    })
  })
  it('is off by default: the whole first sentence is the heading, the name stays', () => {
    expect(splitEditorialGreeting('Guten Morgen, Fabian! Heute ist es ruhig.')).toEqual({ title: 'Guten Morgen, Fabian!', intro: 'Heute ist es ruhig.' })
  })
  it('keeps a single sentence without separator as the heading only', () => {
    expect(splitEditorialGreeting('Guten Morgen Fabian!')).toEqual({ title: 'Guten Morgen Fabian!', intro: null })
  })
  it('does not cut inside times or numbers', () => {
    expect(splitEditorialGreeting('Heute um 11:30 ist alles ruhig 9,5 Punkte.')).toEqual({ title: 'Heute um 11:30 ist alles ruhig 9,5 Punkte.', intro: null })
  })
  it('is null without a text, so the deterministic greeting stays', () => {
    expect(splitEditorialGreeting(undefined)).toBeNull()
    expect(splitEditorialGreeting('   ')).toBeNull()
  })
})

describe('resolveEditorialHead', () => {
  it('uses the two delivered fields as they are, never cutting the line at a comma', () => {
    expect(resolveEditorialHead('Guten Morgen, Fabian!', 'Heute um 16:00 steht der Quarterlo-Termin. Sonst ist es ruhig.')).toEqual({
      title: 'Guten Morgen, Fabian!',
      intro: 'Heute um 16:00 steht der Quarterlo-Termin. Sonst ist es ruhig.',
    })
  })
  it('keeps a long greeting line whole when the intro field is there', () => {
    expect(resolveEditorialHead("Servus Fabian, heute wird's sportlich: Um 16:00 steht der Termin.", 'Der Rest ist ruhig.')).toEqual({
      title: "Servus Fabian, heute wird's sportlich: Um 16:00 steht der Termin.",
      intro: 'Der Rest ist ruhig.',
    })
  })
  it('legacy text without an intro field behaves as before: first sentence heading, rest intro', () => {
    const legacy = 'Guten Morgen, Fabian! Heute ist es ruhig.'
    expect(resolveEditorialHead(legacy, undefined)).toEqual(splitEditorialGreeting(legacy))
    expect(resolveEditorialHead(legacy, '  ')).toEqual({ title: 'Guten Morgen, Fabian!', intro: 'Heute ist es ruhig.' })
  })
  it('is null without any text, so the deterministic greeting stays', () => {
    expect(resolveEditorialHead(undefined, undefined)).toBeNull()
  })
})
