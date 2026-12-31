import { describe, expect, it } from 'vitest'
import { renderCanonicalAgentChatPrompt } from '../../ai-employees/canonical/sources/chat/prompt'

describe('AI employee identity context', () => {
  it('renders Canonical agent runtime chat identity from the resolved user profile before raw auth id', () => {
    const prompt = renderCanonicalAgentChatPrompt({
      requestedByUserId: 'auth-user-id',
      toolDefinitions: [],
      context: {
        agent: { name: 'SARA' },
        loadedAt: new Date('2026-04-27T12:00:00.000Z'),
        currentInteraction: {
          id: 'profile-id',
          display_name: 'Display Name',
          full_name: 'Full Name',
          email: 'person@example.test',
        },
      } as any,
    })

    expect(prompt).toContain('<active_user_id>profile-id</active_user_id>')
    expect(prompt).toContain('<active_user_full_name>Full Name</active_user_full_name>')
    expect(prompt).toContain('<login_profile_email>person@example.test</login_profile_email>')
    expect(prompt).not.toContain('<active_user_email>')
    expect(prompt).not.toContain('<active_user_id>auth-user-id</active_user_id>')
  })

  it('renders the workspace identity block after the mailboxes, outside the tool manifest', () => {
    const block = [
      '<workspace_identity>',
      'Our domains (2): main-brand.at, second-brand.at',
      '</workspace_identity>',
    ].join('\n')
    const base = {
      agent: { name: 'SARA' },
      loadedAt: new Date('2026-04-27T12:00:00.000Z'),
      currentInteraction: { id: 'profile-id', email: 'person@example.test' },
    }
    const without = renderCanonicalAgentChatPrompt({
      requestedByUserId: 'auth-user-id',
      toolDefinitions: [],
      context: base as any,
    })
    const withBlock = renderCanonicalAgentChatPrompt({
      requestedByUserId: 'auth-user-id',
      toolDefinitions: [],
      context: { ...base, workspace_identity_block: block } as any,
    })

    expect(without).not.toContain('<workspace_identity>')
    expect(withBlock).toContain(block)
    expect(withBlock.indexOf('</mail_identity>')).toBeLessThan(withBlock.indexOf(block))
    expect(withBlock.indexOf(block)).toBeLessThan(withBlock.indexOf('<surface>chat</surface>'))
    // The block is the whole difference: its bytes plus one newline.
    expect(Buffer.byteLength(withBlock, 'utf8') - Buffer.byteLength(without, 'utf8')).toBe(
      Buffer.byteLength(block, 'utf8') + 1
    )
  })
})
