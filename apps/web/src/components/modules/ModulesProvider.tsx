'use client'

import { createContext, useCallback, useContext, useEffect, useMemo, type ReactNode } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { usePathname, useRouter } from 'next/navigation'
import { getModulesSettings, updateModulesSettings, type ModulePatch } from '@/lib/api/modules'
import {
  MODULE_CATALOG,
  findModuleByPath,
  getDefaultModuleStates,
  type ModuleCatalogItem,
  type ModuleKey,
  type ModuleState,
} from '@/lib/modules/catalog'
import { getTenantId, useAuth } from '@/lib/supabase/auth-context'

export interface ModulesQuerySubject {
  tenantId: string
  userId: string
}

export const modulesQueryKeys = {
  all: ['module-settings'] as const,
  subject: ({ tenantId, userId }: ModulesQuerySubject) =>
    ['module-settings', 'tenant', tenantId, 'user', userId] as const,
}

export function getModulesQuerySubject(
  user: ReturnType<typeof useAuth>['user']
): ModulesQuerySubject | null {
  if (!user?.id) return null
  try {
    return { tenantId: getTenantId(user), userId: user.id }
  } catch {
    return null
  }
}

interface ModulesContextValue {
  modules: Record<ModuleKey, ModuleState>
  order: ModuleKey[]
  catalog: ModuleCatalogItem[]
  loading: boolean
  error: string | null
  refresh: () => Promise<void>
  updateModules: (
    patch: Record<string, ModulePatch>,
    order?: ModuleKey[]
  ) => Promise<Record<ModuleKey, ModuleState>>
  reorderModules: (order: ModuleKey[]) => Promise<ModuleKey[]>
  isActive: (key: ModuleKey) => boolean
  isVisible: (key: ModuleKey) => boolean
}

const ModulesContext = createContext<ModulesContextValue | undefined>(undefined)

function ModulesRouteBoundary({ children }: { children: ReactNode }) {
  const pathname = usePathname()
  const router = useRouter()
  const { loading, isActive } = useModules()

  const currentModule = useMemo(() => findModuleByPath(pathname), [pathname])
  const isBlocked = currentModule ? !isActive(currentModule.key as ModuleKey) : false

  useEffect(() => {
    if (!loading && currentModule && isBlocked) {
      router.replace(`/settings/modules?blocked=${encodeURIComponent(currentModule.key)}`)
    }
  }, [currentModule, isBlocked, loading, router])

  // Module settings refine navigation and may redirect a disabled destination, but they must not
  // unmount the already rendered shell/page while that tenant-scoped read is in flight.
  return <>{children}</>
}

export function ModulesProvider({ children }: { children: ReactNode }) {
  const { user, loading: authLoading } = useAuth()
  const queryClient = useQueryClient()
  const querySubject = useMemo(() => getModulesQuerySubject(user), [user])
  const defaultModules = useMemo(() => getDefaultModuleStates(), [])
  const defaultOrder = useMemo(() => MODULE_CATALOG.map((item) => item.key as ModuleKey), [])
  const queryKey = querySubject
    ? modulesQueryKeys.subject(querySubject)
    : [...modulesQueryKeys.all, 'inactive']
  const modulesQuery = useQuery({
    queryKey,
    queryFn: getModulesSettings,
    enabled: !authLoading && Boolean(querySubject),
    staleTime: Number.POSITIVE_INFINITY,
    gcTime: 30 * 60 * 1000,
    retry: false,
  })
  const modules = modulesQuery.data?.modules ?? defaultModules
  const order = modulesQuery.data?.order ?? defaultOrder
  const loading = authLoading || (Boolean(querySubject) && modulesQuery.isPending)
  const error = modulesQuery.error
    ? modulesQuery.error instanceof Error
      ? modulesQuery.error.message
      : 'Failed to load modules settings'
    : null

  const refresh = useCallback(async () => {
    if (!querySubject) return
    await modulesQuery.refetch()
  }, [modulesQuery, querySubject])

  const updateModules = useCallback(
    async (patch: Record<string, ModulePatch>, nextOrder?: ModuleKey[]) => {
      const result = await updateModulesSettings({
        modules: patch,
        ...(nextOrder ? { order: nextOrder } : {}),
      })
      if (querySubject) {
        queryClient.setQueryData(modulesQueryKeys.subject(querySubject), result)
      }
      return result.modules
    },
    [queryClient, querySubject]
  )

  const reorderModules = useCallback(
    async (nextOrder: ModuleKey[]) => {
      const result = await updateModulesSettings({ order: nextOrder })
      if (querySubject) {
        queryClient.setQueryData(modulesQueryKeys.subject(querySubject), result)
      }
      return result.order
    },
    [queryClient, querySubject]
  )

  const orderedCatalog = useMemo(() => {
    const indexByKey = new Map(order.map((key, index) => [key, index]))
    // A catalog entry the saved order does not know (a destination that exists only in the web
    // catalog) sits right after the entry before it in the catalog, instead of being pushed to the
    // end of the navigation.
    let previousRank = -1
    const rankByKey = new Map<string, number>()
    for (const item of MODULE_CATALOG) {
      const known = indexByKey.get(item.key as ModuleKey)
      previousRank = known ?? previousRank + 0.001
      rankByKey.set(item.key, previousRank)
    }
    return [...MODULE_CATALOG].sort(
      (left, right) => (rankByKey.get(left.key) ?? 0) - (rankByKey.get(right.key) ?? 0)
    )
  }, [order])

  const value = useMemo<ModulesContextValue>(
    () => ({
      modules,
      order,
      catalog: orderedCatalog,
      loading,
      error,
      refresh,
      updateModules,
      reorderModules,
      isActive: (key: ModuleKey) => modules[key]?.active ?? true,
      isVisible: (key: ModuleKey) => {
        const moduleState = modules[key]
        return moduleState?.active !== false && moduleState?.show !== false
      },
    }),
    [error, loading, modules, order, orderedCatalog, refresh, reorderModules, updateModules]
  )

  return (
    <ModulesContext.Provider value={value}>
      <ModulesRouteBoundary>{children}</ModulesRouteBoundary>
    </ModulesContext.Provider>
  )
}

export function useModules() {
  const context = useContext(ModulesContext)
  if (!context) {
    throw new Error('useModules must be used within a ModulesProvider')
  }
  return context
}
