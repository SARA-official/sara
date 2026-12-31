import type { ReactNode } from 'react'
import { render } from '@testing-library/react'
import { NextIntlClientProvider } from 'next-intl'
import { describe, expect, it, vi } from 'vitest'

import { SARA_PORTRAIT_SRC } from '../../../model/portrait'
import type { ChatMessageView } from '../../../model/read-model'
import { MessageTurn } from '../MessageTurn'
import { messageView, testMessages } from './test-harness'

vi.mock('@/design-system', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/design-system')>()
  return {
    ...actual,
    Avatar: ({ label, name, src }: { label: string; name?: string; src?: string }) => (
      <span
        role="img"
        aria-label={label}
        data-testid="turn-avatar"
        data-avatar-name={name ?? ''}
        data-avatar-src={src ?? ''}
      />
    ),
  }
})

const PROFILE_AVATAR_URL = '/avatar/user/user-1?v=profile-7'

const actions = {
  onCopyMessage: null,
  onCopyTranscript: null,
  onFork: null,
  onToggleContext: null,
  onDelete: null,
}

const messages = {
  ...testMessages,
  chat: {
    ...testMessages.chat,
    turn: { ...testMessages.chat.turn, systemLabel: 'System' },
  },
}

function renderTurn(role: ChatMessageView['role'], children: ReactNode = 'Message body') {
  return render(
    <NextIntlClientProvider locale="en" messages={messages} timeZone="Europe/Vienna">
      <MessageTurn
        message={messageView({ role })}
        currentUserAvatarUrl={PROFILE_AVATAR_URL}
        isSourceTurnActive={false}
        onSelectMessageSources={vi.fn()}
        onOpenSourcePeek={vi.fn()}
        actions={actions}
      >
        {children}
      </MessageTurn>
    </NextIntlClientProvider>
  )
}

describe('MessageTurn avatar authorship', () => {
  it('gives a human-user turn the authenticated profile avatar', () => {
    const { container } = renderTurn('user')
    const turn = container.querySelector('[data-author-kind="human-user"]')

    expect(turn).not.toBeNull()
    expect(turn?.querySelector('[data-testid="turn-avatar"]')).toHaveAttribute(
      'data-avatar-src',
      PROFILE_AVATAR_URL
    )
    expect(turn?.querySelector('[data-testid="turn-avatar"]')).toHaveAttribute(
      'data-avatar-name',
      'You'
    )
  })

  it('keeps the profile avatar off SARA turns', () => {
    const { container } = renderTurn('assistant')
    const turn = container.querySelector('[data-author-kind="sara-assistant"]')

    expect(turn).not.toBeNull()
    expect(turn?.querySelector('[data-testid="turn-avatar"]')).toHaveAttribute(
      'data-avatar-src',
      SARA_PORTRAIT_SRC
    )
    expect(turn?.querySelector('[data-avatar-src="/avatar/user/user-1?v=profile-7"]')).toBeNull()
  })

  it('renders system notices without a generic user avatar', () => {
    const { container } = renderTurn('system')
    const turn = container.querySelector('[data-author-kind="system"]')

    expect(turn).not.toBeNull()
    expect(turn?.querySelector('[data-testid="turn-avatar"]')).toBeNull()
  })
})
