import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { describe, expect, it } from 'vitest'

import { __validateProgressOnlyChatAnswerPolicyForTest } from './loop'

const loopPath = path.resolve(process.cwd(), 'src/ai-employees/canonical/runtime/loop.ts')

describe('DS-15 model-owned chat reply wording', () => {
  it.each([
    'One moment please, checking now.',
    'As I said above, the research is already done.',
    'Einen Moment bitte, ich prüfe das gerade.',
    'Wie bereits erwähnt, ist die Recherche erledigt.',
    '- Finding one\n- Finding two\n- Finding three',
  ])('does not classify assistant prose with server-side patterns: %s', (content) => {
    expect(
      __validateProgressOnlyChatAnswerPolicyForTest({
        toolName: 'chat_message_create',
        payload: { content },
        state: {
          sourceType: 'chat',
          successfulToolNames: ['connected_system_read'],
          context: {
            pending_user_message_ids: ['u1'],
            messages: [{ id: 'u1', role: 'user', content: 'Research this fully.' }],
          },
        },
      })
    ).toBeNull()
  })

  it('contains no regex phrase lists or progress/deflection content gate', async () => {
    const source = await readFile(loopPath, 'utf8')

    expect(source).not.toContain('PROGRESS_ONLY_REPLY_PATTERNS')
    expect(source).not.toContain('DEFLECTING_REPLY_PATTERNS')
    expect(source).not.toContain('validateProgressOnlyChatAnswerPolicy(')
    expect(source).not.toContain("matched_kind: 'progress_only'")
    expect(source).not.toContain("matched_kind: 'deflecting_research_answer'")
  })
})
