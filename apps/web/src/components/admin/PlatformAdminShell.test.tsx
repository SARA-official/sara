import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { listPlatformAdminTenants } from '@/lib/api/platform-admin'
import { PlatformAdminShell } from './PlatformAdminShell'

const navigation = vi.hoisted(() => ({
  pathname: '/admin/review',
  search: 'tenant=tenant-2',
  replace: vi.fn(),
}))
const capability = vi.hoisted(() => ({
  isPlatformAdmin: true,
  isChecking: false,
  error: null as Error | null,
  retry: vi.fn(),
}))

vi.mock('next/navigation', () => ({
  usePathname: () => navigation.pathname,
  useRouter: () => ({ replace: navigation.replace }),
  useSearchParams: () => new URLSearchParams(navigation.search),
}))
vi.mock('@/lib/hooks/usePlatformAdminCapability', () => ({
  usePlatformAdminCapability: () => capability,
}))
vi.mock('@/lib/api/platform-admin', async (importOriginal) => {
  const original = await importOriginal<typeof import('@/lib/api/platform-admin')>()
  return { ...original, listPlatformAdminTenants: vi.fn() }
})
vi.mock('@/design-system', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/design-system')>()),
  Combobox: ({
    options,
    value,
    onValueChange,
    disabled,
  }: {
    options: Array<{ value: string; label: string }>
    value: string
    onValueChange: (value: string) => void
    disabled?: boolean
  }) => (
    <select
      aria-label="Operation target"
      value={value}
      onChange={(event) => onValueChange(event.target.value)}
      disabled={disabled}
    >
      {options.map((option) => (
        <option key={option.value || 'platform'} value={option.value}>
          {option.label}
        </option>
      ))}
    </select>
  ),
}))

function renderShell() {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  })
  return render(
    <QueryClientProvider client={queryClient}>
      <PlatformAdminShell>
        <div>Protected admin content</div>
      </PlatformAdminShell>
    </QueryClientProvider>
  )
}

describe('PlatformAdminShell', () => {
  beforeEach(() => {
    navigation.pathname = '/admin/review'
    navigation.search = 'tenant=tenant-2'
    navigation.replace.mockReset()
    capability.isPlatformAdmin = true
    capability.isChecking = false
    capability.error = null
    vi.mocked(listPlatformAdminTenants).mockResolvedValue([
      { id: 'tenant-1', name: 'Acme Workspace' },
      { id: 'tenant-2', name: 'Beta Workspace' },
    ])
  })

  it('shows the explicit target and preserves it across shell navigation', async () => {
    renderShell()

    expect(await screen.findByText('Target workspace: Beta Workspace')).toBeInTheDocument()
    expect(screen.getByText('Platform environment')).toBeInTheDocument()
    expect(screen.getByText('Protected admin content')).toBeInTheDocument()
    expect(screen.getByRole('link', { name: /Overview/i })).toHaveAttribute(
      'href',
      '/admin?tenant=tenant-2'
    )
    expect(screen.getByRole('link', { name: /^Runtime$/i })).toHaveAttribute(
      'href',
      '/admin/runtime?tenant=tenant-2'
    )
    expect(screen.getByRole('link', { name: /Reviewers/i })).toHaveAttribute(
      'href',
      '/admin/reviewers?tenant=tenant-2'
    )
    expect(screen.getByRole('link', { name: /Limits & usage/i })).toHaveAttribute(
      'href',
      '/admin/limits?tenant=tenant-2'
    )
  })

  it('changes and clears the target without discarding unrelated page parameters', async () => {
    navigation.search = 'tenant=tenant-2&status=open'
    renderShell()

    await screen.findByText('Target workspace: Beta Workspace')
    const target = await screen.findByRole('combobox', { name: 'Operation target' })
    fireEvent.change(target, { target: { value: 'tenant-1' } })
    expect(navigation.replace).toHaveBeenLastCalledWith(
      '/admin/review?tenant=tenant-1&status=open',
      { scroll: false }
    )

    fireEvent.change(target, { target: { value: '' } })
    expect(navigation.replace).toHaveBeenLastCalledWith('/admin/review?status=open', {
      scroll: false,
    })
  })

  it('does not expose admin content to an ordinary account', async () => {
    capability.isPlatformAdmin = false
    renderShell()

    await waitFor(() => {
      expect(screen.queryByText('Protected admin content')).not.toBeInTheDocument()
    })
    expect(
      screen.queryByRole('navigation', { name: 'Platform administration' })
    ).not.toBeInTheDocument()
  })
})
