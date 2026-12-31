import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import {
  ModulesProvider,
  getModulesQuerySubject,
  modulesQueryKeys,
  useModules,
} from './ModulesProvider'
import { getDefaultModuleStates, MODULE_CATALOG, type ModuleKey } from '@/lib/modules/catalog'

const state = vi.hoisted(() => ({
  user: {
    id: 'user-1',
    user_metadata: { tenant_id: 'tenant-a' },
  } as any,
  getModulesSettings: vi.fn(),
  updateModulesSettings: vi.fn(),
}))

vi.mock('next/navigation', () => ({
  usePathname: () => '/',
  useRouter: () => ({ replace: vi.fn() }),
}))
vi.mock('@/lib/supabase/auth-context', () => ({
  useAuth: () => ({ user: state.user, loading: false }),
  getTenantId: (user: any) => user.user_metadata.tenant_id,
}))
vi.mock('@/lib/api/modules', () => ({
  getModulesSettings: state.getModulesSettings,
  updateModulesSettings: state.updateModulesSettings,
}))

function settings(homeVisible: boolean) {
  const modules = getDefaultModuleStates()
  modules.home = { ...modules.home, show: homeVisible }
  return {
    version: 'v1' as const,
    modules,
    order: MODULE_CATALOG.map((item) => item.key as ModuleKey),
    catalog: [],
  }
}

function Probe() {
  const { isVisible, loading, updateModules } = useModules()
  return (
    <>
      <output>{loading ? 'loading' : isVisible('home') ? 'visible' : 'hidden'}</output>
      <button
        type="button"
        onClick={() =>
          void updateModules(
            { home: { placement: 'more' } },
            [...MODULE_CATALOG.map((item) => item.key as ModuleKey)].reverse()
          ).catch(() => {})
        }
      >
        move home
      </button>
      <button type="button" onClick={() => void updateModules({ home: { show: false } })}>
        hide home
      </button>
    </>
  )
}

function renderProvider(queryClient: QueryClient) {
  return render(
    <QueryClientProvider client={queryClient}>
      <ModulesProvider>
        <Probe />
      </ModulesProvider>
    </QueryClientProvider>
  )
}

describe('ModulesProvider query ownership', () => {
  beforeEach(() => {
    state.user = { id: 'user-1', user_metadata: { tenant_id: 'tenant-a' } }
    state.getModulesSettings.mockReset().mockResolvedValue(settings(true))
    state.updateModulesSettings.mockReset().mockResolvedValue(settings(false))
  })

  it('partitions the retained module settings cache by tenant and user', async () => {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    state.getModulesSettings
      .mockResolvedValueOnce(settings(true))
      .mockResolvedValueOnce(settings(false))

    const view = renderProvider(queryClient)
    await waitFor(() => expect(screen.getByText('visible')).toBeInTheDocument())
    expect(state.getModulesSettings).toHaveBeenCalledTimes(1)

    view.rerender(
      <QueryClientProvider client={queryClient}>
        <ModulesProvider>
          <Probe />
        </ModulesProvider>
      </QueryClientProvider>
    )
    expect(state.getModulesSettings).toHaveBeenCalledTimes(1)

    state.user = { id: 'user-1', user_metadata: { tenant_id: 'tenant-b' } }
    view.rerender(
      <QueryClientProvider client={queryClient}>
        <ModulesProvider>
          <Probe />
        </ModulesProvider>
      </QueryClientProvider>
    )
    await waitFor(() => expect(screen.getByText('hidden')).toBeInTheDocument())
    expect(state.getModulesSettings).toHaveBeenCalledTimes(2)
    expect(
      queryClient.getQueryData(modulesQueryKeys.subject({ tenantId: 'tenant-a', userId: 'user-1' }))
    ).toEqual(settings(true))
    expect(
      queryClient.getQueryData(modulesQueryKeys.subject({ tenantId: 'tenant-b', userId: 'user-1' }))
    ).toEqual(settings(false))
  })

  it('updates only the active subject cache after the module mutation', async () => {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    renderProvider(queryClient)
    await waitFor(() => expect(screen.getByText('visible')).toBeInTheDocument())

    fireEvent.click(screen.getByRole('button', { name: 'hide home' }))
    await waitFor(() => expect(screen.getByText('hidden')).toBeInTheDocument())

    const subject = getModulesQuerySubject(state.user)
    expect(subject).toEqual({ tenantId: 'tenant-a', userId: 'user-1' })
    expect(state.updateModulesSettings).toHaveBeenCalledWith({ modules: { home: { show: false } } })
    expect(state.getModulesSettings).toHaveBeenCalledTimes(1)
    expect(queryClient.getQueryData(modulesQueryKeys.subject(subject!))).toEqual(settings(false))
  })
  it('saves placement and full order in one request and caches the canonical answer', async () => {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    const answer = settings(true)
    answer.modules.home.placement = 'more'
    answer.order.reverse()
    state.updateModulesSettings.mockResolvedValue(answer)
    renderProvider(queryClient)
    await waitFor(() => expect(screen.getByText('visible')).toBeInTheDocument())
    fireEvent.click(screen.getByRole('button', { name: 'move home' }))
    await waitFor(() =>
      expect(
        queryClient.getQueryData(
          modulesQueryKeys.subject({ tenantId: 'tenant-a', userId: 'user-1' })
        )
      ).toEqual(answer)
    )
    expect(state.updateModulesSettings).toHaveBeenCalledTimes(1)
    expect(state.updateModulesSettings).toHaveBeenCalledWith({
      modules: { home: { placement: 'more' } },
      order: answer.order,
    })
    expect(state.getModulesSettings).toHaveBeenCalledTimes(1)
  })

  it('preserves the cached placement and order when the combined request fails', async () => {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    state.updateModulesSettings.mockRejectedValue(new Error('Save failed'))
    renderProvider(queryClient)
    await waitFor(() => expect(screen.getByText('visible')).toBeInTheDocument())
    fireEvent.click(screen.getByRole('button', { name: 'move home' }))
    await waitFor(() => expect(state.updateModulesSettings).toHaveBeenCalledTimes(1))
    expect(
      queryClient.getQueryData(modulesQueryKeys.subject({ tenantId: 'tenant-a', userId: 'user-1' }))
    ).toEqual(settings(true))
  })
})
