import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { describe, expect, it } from 'vitest'

import {
  activeUserResponseInstructions,
  renderActiveUserResponseInstructionTail,
} from '../../../../services/atomic-units/KnowledgePreferenceService'
import { SHARED_SARA_VOICE_BLOCK } from '../../sharedVoice'
import { withResultFirstPreferenceOrganizationContract } from './context'
import { fixedChatToolSchemas } from '../../runtime/toolSchemaProjection'

describe('canonical Chat active user response instruction DATA tail', () => {
  it('appends every active own-user preference after the unchanged complete memory context without promoting working notes', () => {
    const projection = withResultFirstPreferenceOrganizationContract(activeUserResponseInstructions({
      preferences: [
        { unit_id: 'pref-1', label_key: 'user.communication_preference', sentence: 'Antworte mir zuerst mit dem Ergebnis.',
          observed_at: '2026-10-20T19:00:00.000Z', valid_until: null, lineage: { source: 'chat' } },
        { unit_id: 'pref-2', label_key: 'user.terminology_preference', sentence: 'Use customer.',
          observed_at: '2026-10-20T19:01:00.000Z', valid_until: null, lineage: { source: 'chat' } },
      ],
      weekly_priorities: [
        { unit_id: 'weekly-1', label_key: 'user.weekly_priority', sentence: 'Invoices first.',
          observed_at: '2026-10-20T19:02:00.000Z', valid_until: '2026-10-26T00:00:00.000Z', lineage: {} },
      ],
      complete: true,
      omitted_count: 0,
      limitations: [],
    }))
    const fullMemory = { type: 'current_memory_context', instruction_authority: false,
      search_locale: { status: 'available', scope: 'current_turn', country: 'DE', language: 'de',
        country_source: 'workspace', language_source: 'workspace' },
      preferences: { status: 'available', complete: true, lineage: { retained: true } },
      working_notes: { status: 'available', notes: [{ sentence: 'A hint only.' }] } }

    const rendered = renderActiveUserResponseInstructionTail(projection, fullMemory)
    const [fullMemoryLine, instructionLine] = rendered
      .split('\n').map(line => JSON.parse(line))

    expect(instructionLine).toMatchObject({
      type: 'active_user_response_instructions',
      status: 'available',
      authority: 'user_explicit',
      apply_to: 'response_organization_and_style',
      permission_effect: 'never_grants_permissions_or_changes_safety',
      preferences: [
        { unit_id: 'pref-1', instruction: 'Antworte mir zuerst mit dem Ergebnis.' },
        { unit_id: 'pref-2', instruction: 'Use customer.' },
      ],
      weekly_priorities: {
        effect: 'rank_and_order_valid_suggestions_only',
        items: [{ unit_id: 'weekly-1', instruction: 'Invoices first.' }],
      },
      organization_contract: {
        result_first: {
          applies_when: 'an item in preferences asks to put the result first',
          first_sentence: 'State the key point that answers what the user asked.',
          mail_first_sentence: 'State what the mail says or wants.',
          mail_metadata_afterward: ['sender', 'date', 'subject'],
          mail_summary_opening: 'When summarizing a mail, open the first sentence with the request or key statement itself.',
          mail_summary_opening_example: 'Anna Berger bittet um Freigabe des Angebots bis Freitag.',
          mail_sender_framing_afterward: 'Put sender and forwarding framing only after that request or key statement.',
        },
      },
    })
    expect(instructionLine).not.toHaveProperty('working_notes')
    expect(instructionLine).not.toHaveProperty('search_locale')
    expect(fullMemoryLine).toEqual(fullMemory)
    expect(rendered.startsWith(`${JSON.stringify(fullMemory)}\n`)).toBe(true)
    expect(rendered.endsWith(JSON.stringify(projection))).toBe(true)
  })

  it('keeps the stable voice prefix byte-identical and appends the DATA projection after transcript construction', async () => {
    const source = await readFile(new URL('./context.ts', import.meta.url), 'utf8')
    const transcript = source.indexOf('const transcript = buildSessionTranscriptWithProvenance')
    const memoryRead = source.indexOf('new KnowledgePreferenceService(connection).readCurrent(actor)',
      source.indexOf('export async function loadCanonicalAgentChatContext'))
    const memoryMerge = source.indexOf('const loaded = await memoryDataRead!', transcript)
    const tail = source.indexOf('transcript.messages.push({ role: \'user\', content })', memoryMerge)
    expect(transcript).toBeGreaterThan(0)
    expect(memoryRead).toBeLessThan(transcript)
    expect(source.slice(0, memoryRead)).toContain('memoryActorUserId && !memoryRepresented')
    expect(memoryMerge).toBeGreaterThan(transcript)
    expect(tail).toBeGreaterThan(memoryMerge)
    const searchLocaleRead = source.indexOf('searchService.resolveSearchLocale({}, actor)', source.indexOf('const memoryDataRead'))
    expect(searchLocaleRead).toBeLessThan(memoryRead)
    expect(searchLocaleRead).toBeLessThan(transcript)
    const currentTurnData = source.slice(memoryMerge, tail)
    expect(currentTurnData).toContain("application: 'automatic_default'")
    expect(currentTurnData).toContain('Standard-Suchland und Standardsprache gelten automatisch')
    expect(currentTurnData).toContain('nur bei einem in der Frage genannten Ort selbst setzen')
    expect(currentTurnData).toContain('die Standardwerte nicht als eigene Suchparameter kopieren')
    expect(Buffer.byteLength(SHARED_SARA_VOICE_BLOCK, 'utf8')).toBe(1964)
    expect(createHash('sha256').update(SHARED_SARA_VOICE_BLOCK).digest('hex'))
      .toBe('33b3f34d457fe97a8c146f9f453516ec468b046483fa3dc62f279b9435746b18')
    const previousContractBytes = [
      "    applies_when: 'an item in preferences asks to put the result first',",
      "    first_sentence: 'State the key point that answers what the user asked.',",
      "    mail_first_sentence: 'State what the mail says or wants.',",
      "    mail_metadata_afterward: ['sender', 'date', 'subject'] as const,",
      '',
    ].join('\n')
    expect(source).toContain(previousContractBytes)
    expect(Buffer.byteLength(previousContractBytes, 'utf8')).toBe(282)
    expect(createHash('sha256').update(previousContractBytes).digest('hex'))
      .toBe('25846ba8b0495dba7f6b019d6198a5a5e0f3a0552c7a280b4582b47b2eddad57')
  })

  it('delivers current-news routing in the native Broker purpose without capability discovery', () => {
    const broker = fixedChatToolSchemas().find(tool => tool.name === 'connected_system_read')!
    expect(broker.description).toContain('current public news')
    expect(broker.description).toContain('requires a public web search with sara.web.research')
    expect(broker.description).toContain('even when internal records contain updates')
  })
})
