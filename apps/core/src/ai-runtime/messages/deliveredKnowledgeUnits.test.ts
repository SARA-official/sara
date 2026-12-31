import { describe, expect, it } from 'vitest'
import { dedupeDeliveredKnowledgeUnits, type DeliveredKnowledgeMessage } from './deliveredKnowledgeUnits'

interface Unit {
  ref: string
  label: string
  revision?: string
  claim?: string
}

function knowledgeResult(units: Unit[], toolUseId: string): DeliveredKnowledgeMessage {
  const records = units.map(unit => ({
    ref: unit.ref,
    ...(unit.revision ? { revision: unit.revision } : {}),
    source_refs: ['source:one'],
    assertion_json: JSON.stringify({ claim: unit.claim ?? `Aussage zu ${unit.ref}`, label: unit.label }),
  }))
  const result = JSON.stringify({
    reads: [{
      read_id: `read_${toolUseId}`,
      status: 'success',
      result: { result: { status: 'success', records } },
    }],
  })
  return {
    role: 'user',
    content: `[SARA tool result log]\n${JSON.stringify({
      type: 'tool_results',
      tool_results: [{ tool_use_id: toolUseId, tool: 'execute', status: 'success', result }],
    })}`,
  }
}

function readRecords(message: DeliveredKnowledgeMessage): Array<Record<string, unknown>> {
  const envelope = JSON.parse(message.content.slice('[SARA tool result log]\n'.length)) as {
    tool_results: Array<{ result: string }>
  }
  const result = JSON.parse(envelope.tool_results[0]!.result) as {
    reads: Array<{ result: { result: { records: Array<Record<string, unknown>> } } }>
  }
  return result.reads[0]!.result.result.records
}

function headerOf(message: DeliveredKnowledgeMessage): unknown {
  return (JSON.parse(message.content.slice('[SARA tool result log]\n'.length)) as Record<string, unknown>)
    .bereits_oben_geliefert
}

describe('dedupeDeliveredKnowledgeUnits', () => {
  it('turns the same unit in a second result into a reference line and counts it in the head', () => {
    const first = knowledgeResult([
      { ref: 'unit_1', label: 'Erste Einheit', revision: 'rev_1' },
      { ref: 'unit_2', label: 'Zweite Einheit', revision: 'rev_1' },
    ], 'call_1')
    const second = knowledgeResult([
      { ref: 'unit_1', label: 'Erste Einheit', revision: 'rev_1' },
      { ref: 'unit_3', label: 'Dritte Einheit', revision: 'rev_1' },
    ], 'call_2')

    const [firstOutput, secondOutput] = dedupeDeliveredKnowledgeUnits([first, second])

    expect(firstOutput!.content).toBe(first.content)
    const rows = readRecords(secondOutput!)
    expect(rows[0]).toEqual({ ref: 'unit_1', label: 'Erste Einheit', bereits_geliefert: 1 })
    expect(rows[1]).toEqual(expect.objectContaining({ ref: 'unit_3' }))
    expect(rows[1]!.assertion_json).toBeTypeOf('string')
    expect(headerOf(secondOutput!)).toBe(1)
    expect(headerOf(firstOutput!)).toBeUndefined()
  })

  it('keeps the full row when the earlier revision changed', () => {
    const first = knowledgeResult([{ ref: 'unit_1', label: 'Erste Einheit', revision: 'rev_1' }], 'call_1')
    const second = knowledgeResult([{ ref: 'unit_1', label: 'Erste Einheit', revision: 'rev_2' }], 'call_2')

    const [, secondOutput] = dedupeDeliveredKnowledgeUnits([first, second])

    const rows = readRecords(secondOutput!)
    expect(rows[0]).toEqual(expect.objectContaining({ ref: 'unit_1', revision: 'rev_2' }))
    expect(rows[0]!.assertion_json).toBeTypeOf('string')
    expect(headerOf(secondOutput!)).toBeUndefined()
  })

  it('keeps the full row when a changed claim carries no revision field', () => {
    const first = knowledgeResult([{ ref: 'unit_1', label: 'Erste Einheit', claim: 'alt' }], 'call_1')
    const second = knowledgeResult([{ ref: 'unit_1', label: 'Erste Einheit', claim: 'neu' }], 'call_2')

    const [, secondOutput] = dedupeDeliveredKnowledgeUnits([first, second])

    expect(readRecords(secondOutput!)[0]).toEqual(expect.objectContaining({ ref: 'unit_1' }))
    expect(readRecords(secondOutput!)[0]!.assertion_json).toBeTypeOf('string')
    expect(headerOf(secondOutput!)).toBeUndefined()
  })

  it('keeps the full row when compaction removed the earlier message from the view', () => {
    const first = knowledgeResult([{ ref: 'unit_1', label: 'Erste Einheit', revision: 'rev_1' }], 'call_1')
    const second = knowledgeResult([{ ref: 'unit_1', label: 'Erste Einheit', revision: 'rev_1' }], 'call_2')

    const [secondOutput] = dedupeDeliveredKnowledgeUnits([second])

    expect(secondOutput!.content).toBe(second.content)
    expect(readRecords(secondOutput!)[0]!.assertion_json).toBeTypeOf('string')
    expect(dedupeDeliveredKnowledgeUnits([first, second])[1]!.content).not.toBe(second.content)
  })

  it('keeps the first round byte for byte and yields the same bytes for the same history', () => {
    const first = knowledgeResult([{ ref: 'unit_1', label: 'Erste Einheit', revision: 'rev_1' }], 'call_1')
    const second = knowledgeResult([{ ref: 'unit_1', label: 'Erste Einheit', revision: 'rev_1' }], 'call_2')

    const alone = dedupeDeliveredKnowledgeUnits([first])
    const withLater = dedupeDeliveredKnowledgeUnits([first, second])
    const repeated = dedupeDeliveredKnowledgeUnits([first, second])

    expect(alone[0]!.content).toBe(first.content)
    expect(withLater[0]!.content).toBe(alone[0]!.content)
    expect(repeated.map(message => message.content)).toEqual(withLater.map(message => message.content))
  })
})
