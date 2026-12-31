import { describe, expect, it } from 'vitest'

import {
  composeTurnText,
  doorStageHeights,
  filterSlashCommands,
  shortModelLabel,
} from '../composer-door'

describe('the model chip names the model briefly (C2)', () => {
  it('reads a code as vendor and tier, and a human label without the Claude prefix', () => {
    expect(shortModelLabel('deepseek-v4.1-flash-1017')).toBe('DeepSeek Flash')
    expect(shortModelLabel('Claude Opus 5.5')).toBe('Opus 5.5')
    expect(shortModelLabel('claude-opus-4-5-20251101')).toBe('Opus 4.5')
    expect(shortModelLabel('gemini-2.5-pro')).toBe('Gemini 2.5 Pro')
    expect(shortModelLabel(null)).toBeNull()
  })
})

describe('the slash list (J1)', () => {
  const commands = [{ token: '/neu' }, { token: '/skill' }, { token: '/kontakt' }, { token: '/modell' }]

  it('keeps the commands whose token starts with what is typed up to the first space', () => {
    expect(filterSlashCommands(commands, '/').map((command) => command.token)).toHaveLength(4)
    expect(filterSlashCommands(commands, '/mo').map((command) => command.token)).toEqual(['/modell'])
    expect(filterSlashCommands(commands, '/neu bitte')).toEqual([{ token: '/neu' }])
    expect(filterSlashCommands(commands, '/x')).toEqual([])
  })
})

describe('the context line a turn carries (K1)', () => {
  const item = (pick: { name: string; type: string }) => `${pick.name} (${pick.type === 'contact' ? 'Kontakt' : 'Unternehmen'})`
  const line = (items: string) => `Kontext: ${items}`

  it('appends one readable line with every pick and no ids', () => {
    expect(
      composeTurnText(
        'Fass das Angebot zusammen',
        [
          { type: 'contact', id: 'c-1', name: 'Anna Berger' },
          { type: 'company', id: 'k-9', name: 'Hofer GmbH' },
        ],
        item,
        line
      )
    ).toBe('Fass das Angebot zusammen\n\nKontext: Anna Berger (Kontakt), Hofer GmbH (Unternehmen)')
  })

  it('leaves a draft without picks untouched and sends the line alone for an empty draft', () => {
    expect(composeTurnText('nur Text', [], item, line)).toBe('nur Text')
    expect(composeTurnText('', [{ type: 'contact', id: 'c-1', name: 'Anna Berger' }], item, line)).toBe(
      'Kontext: Anna Berger (Kontakt)'
    )
  })
})

describe('the box stages (V1)', () => {
  it('runs Kompakt, Halb, Groß, Vollbild, capped at the space above the box', () => {
    expect(doorStageHeights(120, 800, 700)).toEqual([120, 400, 576, 700])
    expect(doorStageHeights(120, 800, 300)).toEqual([120, 300, 300, 300])
  })
})
