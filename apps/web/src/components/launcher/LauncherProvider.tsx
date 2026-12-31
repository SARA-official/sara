'use client'

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
  type ReactNode,
} from 'react'
import { getModulesSettings } from '@/lib/api/modules'
import {
  MODULE_CATALOG,
  getDefaultModuleStates,
  type ModuleCatalogItem,
  type ModuleKey,
  type ModuleState,
} from '@/lib/modules/catalog'

interface LauncherContextValue {
  modules: Record<ModuleKey, ModuleState>
  order: ModuleKey[]
  catalog: ModuleCatalogItem[]
  loading: boolean
  error: string | null
  refresh: () => Promise<void>
}

const LauncherContext = createContext<LauncherContextValue | null>(null)

export function LauncherProvider({ children }: { children: ReactNode }) {
  const [modules, setModules] = useState<Record<ModuleKey, ModuleState>>(getDefaultModuleStates)
  const [order, setOrder] = useState<ModuleKey[]>(() =>
    MODULE_CATALOG.map((item) => item.key as ModuleKey)
  )
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)

  const refresh = useCallback(async () => {
    setLoading(true)

    try {
      setError(null)
      const result = await getModulesSettings()
      setModules(result.modules)
      setOrder(result.order)
    } catch (loadError) {
      setModules(getDefaultModuleStates())
      setOrder(MODULE_CATALOG.map((item) => item.key as ModuleKey))
      setError(loadError instanceof Error ? loadError.message : 'Failed to load Launcher')
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => {
    void refresh()
  }, [refresh])

  const catalog = useMemo(() => {
    const indexByKey = new Map(order.map((key, index) => [key, index]))
    return [...MODULE_CATALOG].sort(
      (left, right) =>
        (indexByKey.get(left.key as ModuleKey) ?? Number.MAX_SAFE_INTEGER) -
        (indexByKey.get(right.key as ModuleKey) ?? Number.MAX_SAFE_INTEGER)
    )
  }, [order])

  const value = useMemo<LauncherContextValue>(
    () => ({
      modules,
      order,
      catalog,
      loading,
      error,
      refresh,
    }),
    [catalog, error, loading, modules, order, refresh]
  )

  return <LauncherContext.Provider value={value}>{children}</LauncherContext.Provider>
}

export function useLauncherData() {
  const context = useContext(LauncherContext)
  if (!context) {
    throw new Error('useLauncherData must be used within LauncherProvider')
  }
  return context
}
