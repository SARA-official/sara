import { describe, expect, it } from 'vitest'
import { splitTrailingChatReplyDetails } from './chatReplyDetails'

describe('legacy reply details envelope', () => {
  it('relocates the complete trailing block and its stray closing tag exactly once', () => {
    const result = splitTrailingChatReplyDetails('The report covers both sources.\n\n[Details]\nRead: two sources.\nLimits: one attachment unavailable. </details>')
    expect(result).toEqual({ content: 'The report covers both sources.',
      details: 'Read: two sources.\nLimits: one attachment unavailable.', relocated: true })
    expect(splitTrailingChatReplyDetails(result.content, result.details))
      .toEqual({ ...result, relocated: false })
  })

  it('retains separate structured details and accepts a wrapped legacy block', () => {
    expect(splitTrailingChatReplyDetails('Answer.\r\n[Details]\r\n<details>New evidence.</details>', 'Earlier evidence.'))
      .toEqual({ content: 'Answer.', details: 'Earlier evidence.\n\nNew evidence.', relocated: true })
    expect(splitTrailingChatReplyDetails('Answer.\n[Details]\nSame evidence.', 'Same evidence.').details)
      .toBe('Same evidence.')
  })

  it('leaves literal code, inline markers and a missing answer unchanged', () => {
    for (const content of [
      'Example:\n```text\n[Details]\nLiteral example.\n```',
      'Example:\n~~~text\n[Details]\nLiteral example.\n~~~',
      'Use [Details] in this literal example.',
      '[Details]\nOnly metadata, no reply.',
      'Ordinary answer with no extra envelope.',
    ]) expect(splitTrailingChatReplyDetails(content, 'Existing details.'))
      .toEqual({ content, details: 'Existing details.', relocated: false })
  })

  it('relocates paired HTML tails and retains their complete summary and evidence', () => {
    for (const envelope of [
      '<details><summary>Coverage & limits</summary>Both sources read.\nOne attachment unavailable.</details>',
      '<details open>\n<summary>Coverage & limits</summary>\nBoth sources read.\nOne attachment unavailable.\n</details>',
    ]) {
      const result = splitTrailingChatReplyDetails(`Answer.\n\n${envelope}`, 'Earlier evidence.')
      expect(result).toEqual({ content: 'Answer.',
        details: 'Earlier evidence.\n\nCoverage & limits\n\nBoth sources read.\nOne attachment unavailable.',
        relocated: true })
      expect(splitTrailingChatReplyDetails(result.content, result.details)).toEqual({ ...result, relocated: false })
    }
    expect(splitTrailingChatReplyDetails('Answer.\n<details>Both sources read.</details>\n'))
      .toEqual({ content: 'Answer.', details: 'Both sources read.', relocated: true })
  })

  it('preserves fenced, inline, incomplete and non-trailing HTML examples', () => {
    for (const content of [
      'Example:\n```html\n<details><summary>Example</summary>Literal text.</details>\n```',
      'Example:\n~~~html\n<details>Literal text.</details>\n~~~',
      'Use <details>Literal text.</details> inline.',
      'Answer.\n<details>Literal text.</details>\nMore answer.',
      'Answer.\n<details>Unclosed text.',
      'Answer.\n<details>Outer <details>Inner</details></details>',
      '<details>Only metadata, no reply.</details>',
      'Answer.\n<details> </details>',
    ]) expect(splitTrailingChatReplyDetails(content, 'Existing details.'))
      .toEqual({ content, details: 'Existing details.', relocated: false })
  })
})
