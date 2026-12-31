import { fireEvent, render as rtlRender, screen, waitFor } from '@testing-library/react'
import { NextIntlClientProvider } from 'next-intl'
import type { ReactElement } from 'react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { AvatarEditor } from './AvatarEditor'
import {
  getContactAvatarCandidates,
  removeContactAvatar,
  setContactAvatarFromUrl,
  uploadContactAvatar,
} from '@/lib/api/contacts'
import { catalogue } from '@/features/contacts/__tests__/catalogue'

const enCrm = catalogue('crm')

vi.mock('@/lib/api/contacts', () => ({
  ContactsV2HttpError: class ContactsV2HttpError extends Error {
    constructor(
      public readonly status: number,
      public readonly code: string | null = null
    ) {
      super(String(status))
    }
  },
  getContactAvatarCandidates: vi.fn(),
  removeContactAvatar: vi.fn(),
  setContactAvatarFromUrl: vi.fn(),
  uploadContactAvatar: vi.fn(),
}))

// Every string comes from the catalogue: the English copy is what a reader sees.
function render(ui: ReactElement) {
  const wrap = (node: ReactElement) => (
    <NextIntlClientProvider locale="en" messages={{ crm: enCrm }}>
      {node}
    </NextIntlClientProvider>
  )
  const result = rtlRender(wrap(ui))
  return { ...result, rerender: (next: ReactElement) => result.rerender(wrap(next)) }
}

const props = {
  contactId: '00000000-0000-4000-8000-000000000001',
  displayName: 'Ada Lovelace',
  initials: 'AL',
  avatarUrl: '/avatar/contact/00000000-0000-4000-8000-000000000001',
  canWrite: true,
  onChanged: vi.fn(),
}

// The canonical slider and search list measure themselves; jsdom has no ResizeObserver.
class ResizeObserverStub {
  observe() {}
  unobserve() {}
  disconnect() {}
}

beforeEach(() => {
  vi.resetAllMocks()
  vi.unstubAllGlobals()
  vi.stubGlobal('ResizeObserver', ResizeObserverStub)
})

describe('AvatarEditor', () => {
  it('uses the private image and stages all provider suggestions before explicit save', async () => {
    vi.mocked(getContactAvatarCandidates).mockResolvedValue({
      full_name: 'Ada Lovelace',
      company: null,
      email: null,
      has_serper: true,
      candidates: [
        {
          id: 'candidate-1',
          image_url: 'https://example.com/ada.jpg',
          source: 'gravatar',
          label: 'Gravatar',
          confidence: 1,
        },
        {
          id: 'candidate-2',
          image_url: 'https://images.example.com/ada.jpg',
          source: 'serper',
          label: 'Ada portrait on Example',
          confidence: 0.8,
          source_page_url: 'https://www.example.com/ada',
        },
      ],
    })
    vi.mocked(setContactAvatarFromUrl).mockResolvedValue({
      avatar_url: props.avatarUrl,
      dam_asset_id: null,
      source: 'gravatar',
    })
    render(<AvatarEditor {...props} />)
    expect(screen.getByRole('img', { name: 'Ada Lovelace' })).toHaveAttribute(
      'src',
      props.avatarUrl
    )
    const candidate = await screen.findByRole('button', {
      name: 'Choose photo suggestion: Gravatar',
    })
    expect(getContactAvatarCandidates).toHaveBeenCalledTimes(1)
    expect(candidate.querySelector('img')).toHaveAttribute('src', 'https://example.com/ada.jpg')
    expect(candidate.querySelector('img')).toHaveAttribute('referrerpolicy', 'no-referrer')
    expect(
      screen.getByRole('button', { name: 'Choose photo suggestion: Ada portrait on Example' })
    ).toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'example.com' })).toHaveAttribute(
      'href',
      'https://www.example.com/ada'
    )
    fireEvent.click(candidate)
    expect(setContactAvatarFromUrl).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: 'Use suggestion' }))
    await waitFor(() =>
      expect(setContactAvatarFromUrl).toHaveBeenCalledWith(
        props.contactId,
        'https://example.com/ada.jpg',
        'gravatar',
        { zoom: 1, offset_x: 0, offset_y: 0 }
      )
    )
    await waitFor(() => expect(props.onChanged).toHaveBeenCalled())
  })

  it('keeps a candidate available with clear provenance when its remote thumbnail fails', async () => {
    vi.mocked(getContactAvatarCandidates).mockResolvedValue({
      full_name: 'Ada Lovelace',
      company: null,
      email: null,
      has_serper: false,
      candidates: [
        {
          id: 'candidate-broken',
          image_url: 'https://images.example.com/ada.jpg',
          source: 'duckduckgo',
          label: 'Ada Lovelace portrait',
          confidence: 0.8,
          source_page_url: 'https://portrait.example.org/ada',
        },
      ],
    })

    render(<AvatarEditor {...props} />)
    const candidate = await screen.findByRole('button', {
      name: 'Choose photo suggestion: Ada Lovelace portrait',
    })
    fireEvent.error(candidate.querySelector('img')!)

    expect(candidate).toHaveTextContent('Preview unavailable')
    expect(screen.getByRole('link', { name: 'portrait.example.org' })).toHaveAttribute(
      'href',
      'https://portrait.example.org/ada'
    )
    expect(getContactAvatarCandidates).toHaveBeenCalledTimes(1)
  })

  it('previews the Core square crop at the measured frame size before saving', async () => {
    vi.stubGlobal(
      'ResizeObserver',
      class {
        constructor(private readonly callback: ResizeObserverCallback) {}
        observe() {
          this.callback(
            [{ contentRect: { width: 176, height: 176 } } as ResizeObserverEntry],
            this as unknown as ResizeObserver
          )
        }
        unobserve() {}
        disconnect() {}
      }
    )
    vi.mocked(getContactAvatarCandidates).mockResolvedValue({
      full_name: 'Ada Lovelace',
      company: null,
      email: null,
      has_serper: false,
      candidates: [
        {
          id: 'candidate-tall',
          image_url: 'https://images.example.com/ada-tall.jpg',
          source: 'duckduckgo',
          label: 'Ada portrait',
          confidence: 0.8,
        },
      ],
    })

    const { container } = render(<AvatarEditor {...props} />)
    fireEvent.click(
      await screen.findByRole('button', { name: 'Choose photo suggestion: Ada portrait' })
    )
    await screen.findByRole('button', { name: 'Use suggestion' })
    const preview = [...container.querySelectorAll('img')].find(
      (image) =>
        image.getAttribute('src') === 'https://images.example.com/ada-tall.jpg' &&
        !image.hasAttribute('loading')
    )
    expect(preview).toBeDefined()
    Object.defineProperties(preview, {
      naturalWidth: { configurable: true, value: 400 },
      naturalHeight: { configurable: true, value: 800 },
    })
    fireEvent.load(preview!)

    await waitFor(() => {
      const renderedPreview = [...container.querySelectorAll('img')].find(
        (image) =>
          image.getAttribute('src') === 'https://images.example.com/ada-tall.jpg' &&
          !image.hasAttribute('loading')
      )
      expect(renderedPreview).toHaveStyle({ width: '176px', height: '352px' })
      expect(renderedPreview).toHaveStyle({ transform: 'translate(0px, -35.2px)' })
    })
    expect(setContactAvatarFromUrl).not.toHaveBeenCalled()
  })

  it('does not write without permission and rejects invalid uploads', () => {
    const { rerender } = render(<AvatarEditor {...props} canWrite={false} />)
    expect(screen.queryByRole('button', { name: 'Remove picture' })).not.toBeInTheDocument()
    rerender(<AvatarEditor {...props} />)
    fireEvent.change(screen.getByLabelText('Upload image'), {
      target: { files: [new File(['text'], 'bad.txt', { type: 'text/plain' })] },
    })
    expect(screen.getByRole('alert')).toHaveTextContent('under 12 MB')
    expect(uploadContactAvatar).not.toHaveBeenCalled()
  })

  it('retains the avatar and shows an error when removal fails', async () => {
    vi.mocked(removeContactAvatar).mockRejectedValue(new Error('Remove denied'))
    render(<AvatarEditor {...props} />)
    fireEvent.click(screen.getByRole('button', { name: 'Remove picture' }))
    expect(await screen.findByRole('alert')).toHaveTextContent(
      'The picture could not be removed. It is still set.'
    )
    expect(props.onChanged).not.toHaveBeenCalled()
  })

  it('shows the supplied fallback when the private image fails', () => {
    render(<AvatarEditor {...props} />)
    fireEvent.error(screen.getByRole('img', { name: 'Ada Lovelace' }))
    expect(screen.getByRole('img', { name: 'Ada Lovelace' }).tagName).toBe('SPAN')
    expect(screen.getByText('AL')).toBeInTheDocument()
  })

  it('updates the visible state only after a successful removal', async () => {
    vi.mocked(removeContactAvatar).mockResolvedValue(undefined)
    render(<AvatarEditor {...props} />)
    fireEvent.click(screen.getByRole('button', { name: 'Remove picture' }))
    await waitFor(() => expect(props.onChanged).toHaveBeenCalled())
    expect(screen.getByRole('img', { name: 'Ada Lovelace' }).tagName).toBe('SPAN')
    expect(screen.getByRole('button', { name: 'Remove picture' })).toBeDisabled()
  })

  it('names a trashed contact as the reason an upload was refused', async () => {
    const { ContactsV2HttpError } = await import('@/lib/api/contacts')
    vi.mocked(setContactAvatarFromUrl).mockRejectedValue(
      new ContactsV2HttpError(409, 'CONTACT_IN_TRASH')
    )
    vi.mocked(getContactAvatarCandidates).mockResolvedValue({
      full_name: 'Ada Lovelace',
      company: null,
      email: null,
      has_serper: false,
      candidates: [
        {
          id: 'candidate-1',
          image_url: 'https://example.com/ada.jpg',
          source: 'gravatar',
          label: 'Gravatar',
          confidence: 1,
        },
      ],
    })
    render(<AvatarEditor {...props} />)
    fireEvent.click(
      await screen.findByRole('button', { name: 'Choose photo suggestion: Gravatar' })
    )
    fireEvent.click(screen.getByRole('button', { name: 'Use suggestion' }))
    expect(await screen.findByRole('alert')).toHaveTextContent(
      'This contact is in the trash. Restore it before you change its picture.'
    )
  })

  it('has no English left outside the catalogue', () => {
    render(<AvatarEditor {...props} />)
    expect(screen.getByRole('region', { name: 'Contact picture' })).toBeInTheDocument()
    expect(screen.getByText('Private picture')).toBeInTheDocument()
  })
})
