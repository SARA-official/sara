import { NextIntlClientProvider } from 'next-intl'
import type { ReactElement } from 'react'
import enSettings from '@/../messages/en/settings.json'
import { fireEvent, render as rtlRender, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  enrollReviewerKey,
  getReviewCenterAdminMe,
  listReviewerCandidates,
  listReviewerKeys,
  revokeReviewerKey,
} from '@/lib/api/review-center-admin'
import { ReviewerKeyManager } from './ReviewerKeyManager'

vi.mock('@/lib/api/review-center-admin', () => ({
  getReviewCenterAdminMe: vi.fn(),
  enrollReviewerKey: vi.fn(),
  listReviewerCandidates: vi.fn(),
  listReviewerKeys: vi.fn(),
  revokeReviewerKey: vi.fn(),
}))

const me = {
  user: {
    id: 'b2d206db-7085-4a2e-89b3-6b31b3a1721d',
    name: 'Avery Chen',
    email: 'avery@example.com',
  },
  platformAdmin: true,
}

const reviewers = [
  { id: me.user.id, label: 'Avery Chen', email: 'avery@example.com', role: 'admin' as const },
  {
    id: 'c3d206db-7085-4a2e-89b3-6b31b3a1721d',
    label: 'Morgan Rivera',
    email: 'morgan@example.com',
    role: 'user' as const,
  },
]

vi.stubGlobal(
  'ResizeObserver',
  class {
    observe() {}
    unobserve() {}
    disconnect() {}
  }
)
Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', {
  configurable: true,
  value: vi.fn(),
})

afterEach(() => {
  vi.resetAllMocks()
})

describe('ReviewerKeyManager', () => {
  it('enrolls the selected tenant reviewer after a reasoned confirmation', async () => {
    vi.mocked(getReviewCenterAdminMe).mockResolvedValue(me)
    vi.mocked(listReviewerCandidates).mockResolvedValue(reviewers)
    vi.mocked(listReviewerKeys)
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([
        {
          id: 'e3e52b18-42fb-49c4-83c0-2ce2fe6cf41a',
          reviewerUserId: me.user.id,
          keyId: 'reviewer-current-account-v1',
          keyVersion: 1,
          algorithm: 'ed25519',
          publicKeyFingerprint: 'ab'.repeat(32),
          createdAt: '2026-07-15T10:00:00.000Z',
          revokedAt: null,
          revocationReason: null,
        },
      ])
    vi.mocked(enrollReviewerKey).mockResolvedValue({
      id: 'e3e52b18-42fb-49c4-83c0-2ce2fe6cf41a',
      reviewerUserId: me.user.id,
      keyId: 'reviewer-current-account-v1',
      keyVersion: 1,
      algorithm: 'ed25519',
      publicKeyFingerprint: 'ab'.repeat(32),
      createdAt: '2026-07-15T10:00:00.000Z',
      revokedAt: null,
      revocationReason: null,
    })

    render(<ReviewerKeyManager tenantId="tenant-1" />)

    expect(await screen.findByRole('combobox', { name: 'Reviewer' })).toHaveTextContent(
      'Avery Chen'
    )
    expect(screen.queryByText(me.user.id)).not.toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Enroll managed key' }))
    fireEvent.change(screen.getByLabelText('Reason'), {
      target: { value: 'Begin independent review.' },
    })
    fireEvent.click(screen.getByRole('button', { name: 'Enroll key' }))

    await waitFor(() => {
      expect(enrollReviewerKey).toHaveBeenCalledWith({
        tenantId: 'tenant-1',
        reviewerUserId: me.user.id,
        rotateExisting: false,
        reason: 'Begin independent review.',
      })
    })
    expect(await screen.findByText(/managed signing key is now active/i)).toBeInTheDocument()
  })

  it('keeps the fingerprint inside collapsed technical details and revokes with a reason', async () => {
    const fingerprint = 'cd'.repeat(32)
    const key = {
      id: 'e3e52b18-42fb-49c4-83c0-2ce2fe6cf41a',
      reviewerUserId: me.user.id,
      keyId: 'reviewer-current-account-v2',
      keyVersion: 2,
      algorithm: 'ed25519' as const,
      publicKeyFingerprint: fingerprint,
      createdAt: '2026-07-15T10:00:00.000Z',
      revokedAt: null,
      revocationReason: null,
    }
    vi.mocked(getReviewCenterAdminMe).mockResolvedValue(me)
    vi.mocked(listReviewerCandidates).mockResolvedValue(reviewers)
    vi.mocked(listReviewerKeys)
      .mockResolvedValueOnce([key])
      .mockResolvedValueOnce([
        { ...key, revokedAt: '2026-07-15T11:00:00.000Z', revocationReason: 'Access changed.' },
      ])
    vi.mocked(revokeReviewerKey).mockResolvedValue({
      ...key,
      revokedAt: '2026-07-15T11:00:00.000Z',
      revocationReason: 'Access changed.',
    })

    render(<ReviewerKeyManager tenantId="tenant-1" />)

    await screen.findByText('Avery Chen, managed signing key version 2')
    expect(screen.getAllByText('avery@example.com · admin')).toHaveLength(2)
    const details = screen.getByRole('button', { name: 'Technical details' })
    expect(details).toHaveAttribute('aria-expanded', 'false')
    expect(screen.queryByText(fingerprint)).not.toBeInTheDocument()
    fireEvent.click(details)
    expect(screen.getByText(fingerprint)).toBeVisible()

    fireEvent.click(screen.getByRole('button', { name: 'Revoke' }))
    fireEvent.change(screen.getByLabelText('Reason'), { target: { value: 'Access changed.' } })
    fireEvent.click(screen.getByRole('button', { name: 'Revoke key' }))

    await waitFor(() => {
      expect(revokeReviewerKey).toHaveBeenCalledWith({
        tenantId: 'tenant-1',
        keyEnvelopeId: key.id,
        reason: 'Access changed.',
      })
    })
  })

  it('keeps the typed reason when the user taps outside', async () => {
    vi.mocked(getReviewCenterAdminMe).mockResolvedValue(me)
    vi.mocked(listReviewerCandidates).mockResolvedValue(reviewers)
    vi.mocked(listReviewerKeys).mockResolvedValue([])
    render(<ReviewerKeyManager tenantId="tenant-1" />)

    fireEvent.click(await screen.findByRole('button', { name: 'Enroll managed key' }))
    const tapOutside = () => {
      const overlay = document.querySelector('.sara-dialog__overlay')
      if (overlay) fireEvent.pointerDown(overlay)
    }
    fireEvent.change(screen.getByLabelText('Reason'), { target: { value: 'Access review.' } })
    // The dialog starts to listen for outside taps one task after it opened.
    await new Promise((resolve) => setTimeout(resolve, 0))
    tapOutside()
    expect(screen.getByLabelText('Reason')).toHaveValue('Access review.')

    // Without text the same tap closes.
    fireEvent.change(screen.getByLabelText('Reason'), { target: { value: '' } })
    tapOutside()
    await waitFor(() => expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument())
    expect(enrollReviewerKey).not.toHaveBeenCalled()
  })

  it('searches named tenant members and rotates the selected reviewer key', async () => {
    const morganKey = {
      id: 'e3e52b18-42fb-49c4-83c0-2ce2fe6cf41a',
      reviewerUserId: reviewers[1].id,
      keyId: 'reviewer-morgan-v1',
      keyVersion: 1,
      algorithm: 'ed25519' as const,
      publicKeyFingerprint: 'ef'.repeat(32),
      createdAt: '2026-07-15T10:00:00.000Z',
      revokedAt: null,
      revocationReason: null,
    }
    vi.mocked(getReviewCenterAdminMe).mockResolvedValue(me)
    vi.mocked(listReviewerCandidates).mockResolvedValue(reviewers)
    vi.mocked(listReviewerKeys)
      .mockResolvedValueOnce([morganKey])
      .mockResolvedValueOnce([morganKey])
    vi.mocked(enrollReviewerKey).mockResolvedValue(morganKey)

    render(<ReviewerKeyManager tenantId="tenant-1" />)

    fireEvent.click(await screen.findByRole('combobox', { name: 'Reviewer' }))
    fireEvent.change(screen.getByPlaceholderText('Search name, email, or role…'), {
      target: { value: 'Morgan' },
    })
    fireEvent.click(screen.getByText('Morgan Rivera'))
    expect(
      await screen.findByText('Morgan Rivera, managed signing key version 1')
    ).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Rotate' }))
    fireEvent.change(screen.getByLabelText('Reason'), { target: { value: 'Scheduled rotation.' } })
    fireEvent.click(screen.getByRole('button', { name: 'Rotate key' }))

    await waitFor(() => {
      expect(enrollReviewerKey).toHaveBeenCalledWith({
        tenantId: 'tenant-1',
        reviewerUserId: reviewers[1].id,
        rotateExisting: true,
        reason: 'Scheduled rotation.',
      })
    })
  })
})

function render(ui: ReactElement) {
  return rtlRender(ui, {
    wrapper: ({ children }) => (
      <NextIntlClientProvider locale="en" messages={{ settings: enSettings }}>
        {children}
      </NextIntlClientProvider>
    ),
  })
}
