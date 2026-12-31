'use client'

import { useEffect, useMemo, useRef, useState, type ReactNode, type KeyboardEvent } from 'react'
import { useSearchParams } from 'next/navigation'
import { useTranslations } from 'next-intl'
import {
  DndContext,
  PointerSensor,
  TouchSensor,
  pointerWithin,
  useDraggable,
  useDroppable,
  useSensor,
  useSensors,
  type DragEndEvent,
} from '@dnd-kit/core'
import {
  InlineRow,
  SettingsGroup,
  type SettingsRowIcon,
} from '@/components/settings/shared/SettingsControls'
import {
  SettingsGroupSkeleton,
  SettingsPageFrame,
} from '@/components/settings/shared/SettingsPageFrame'
import { Alert, Button, EmptyState, Switch, cn, useToast } from '@/design-system'
import { useModules } from '@/components/modules/ModulesProvider'
import {
  resolveModulePlacement,
  type ModulePlacement,
  type ModuleKey,
  type ModuleState,
} from '@/lib/modules/catalog'
import {
  pluginNavigationKey,
  pluginNavigationLabel,
  usePluginNavigationEntries,
} from '@/lib/api/plugin-navigation'

import styles from './page.module.css'

export default function ModulesSettingsPage() {
  const { catalog, modules, loading, error, updateModules } = useModules()
  const { toast } = useToast()
  const t = useTranslations('settings.modules')
  const tNav = useTranslations('navigation.modules')
  const moduleLabel = (key: ModuleKey) => tNav(key)
  const tPlugins = useTranslations('settings.plugins.navigation')
  const pluginNavigationQuery = usePluginNavigationEntries()
  const pluginEntries = pluginNavigationQuery.data ?? []
  const searchParams = useSearchParams()
  const [pendingKey, setPendingKey] = useState<string | null>(null)
  const [blockedKey, setBlockedKey] = useState<string | null>(null)
  const sensors = useSensors(
    useSensor(PointerSensor, { activationConstraint: { distance: 6 } }),
    useSensor(TouchSensor, { activationConstraint: { delay: 200, tolerance: 8 } })
  )
  const lastBlockedKeyRef = useRef<string | null>(null)

  useEffect(() => {
    const blocked = searchParams.get('blocked')
    if (!blocked) return

    setBlockedKey(blocked)
    if (lastBlockedKeyRef.current === blocked) {
      return
    }

    lastBlockedKeyRef.current = blocked
    const blockedModule = catalog.find((module) => module.key === blocked)
    if (blockedModule) {
      toast({
        title: t('blockedToastTitle', { module: moduleLabel(blockedModule.key as ModuleKey) }),
        description: t('blockedToastDescription'),
        variant: 'destructive',
      })
    }
  }, [catalog, searchParams, toast])

  const blockedLabel = useMemo(
    () =>
      blockedKey && catalog.some((module) => module.key === blockedKey)
        ? moduleLabel(blockedKey as ModuleKey)
        : null,
    [blockedKey, catalog]
  )

  const orderedCatalog = catalog

  const handleToggle = async (moduleKey: ModuleKey, patch: Partial<ModuleState>) => {
    setPendingKey(moduleKey)
    try {
      await updateModules({ [moduleKey]: patch })
      toast({
        title: t('saveSuccessTitle'),
        description: t('saveSuccessDescription'),
      })
    } catch (saveError) {
      toast({
        title: t('saveErrorTitle'),
        description: saveError instanceof Error ? saveError.message : t('saveErrorFallback'),
        variant: 'destructive',
      })
    } finally {
      setPendingKey(null)
    }
  }

  const moveModule = async (
    key: ModuleKey,
    group: ModulePlacement,
    targetKey?: ModuleKey,
    after = false
  ) => {
    if (loading || error || pendingKey || !modules[key]) return
    const nextOrder = orderedCatalog
      .map((item) => item.key as ModuleKey)
      .filter((itemKey) => itemKey !== key)
    const groupKeys = nextOrder.filter(
      (itemKey) => resolveModulePlacement(itemKey, modules[itemKey]) === group
    )
    const target = targetKey ?? groupKeys.at(-1)
    const targetIndex = target ? nextOrder.indexOf(target) : -1
    nextOrder.splice(
      targetIndex < 0 ? nextOrder.length : targetIndex + (!targetKey || after ? 1 : 0),
      0,
      key
    )
    setPendingKey('__order__')
    try {
      await updateModules({ [key]: { placement: group } }, nextOrder)
      requestAnimationFrame(() =>
        document.querySelector<HTMLButtonElement>(`[data-module-handle="${key}"]`)?.focus()
      )
      toast({ title: t('orderSuccessTitle'), description: t('orderSuccessDescription') })
    } catch (saveError) {
      toast({
        title: t('orderErrorTitle'),
        description: saveError instanceof Error ? saveError.message : t('saveErrorFallback'),
        variant: 'destructive',
      })
    } finally {
      setPendingKey(null)
    }
  }

  const handleDragEnd = ({ active, over }: DragEndEvent) => {
    if (!over || active.id === over.id) return
    const target = over.data.current as { group: ModulePlacement; key?: ModuleKey }
    if (target.key === active.id) return
    const translated = active.rect.current.translated
    const after = Boolean(
      target.key &&
      translated &&
      translated.top + translated.height / 2 > over.rect.top + over.rect.height / 2
    )
    void moveModule(active.id as ModuleKey, target.group, target.key, after)
  }

  const handleKeyboard = (event: KeyboardEvent<HTMLButtonElement>, key: ModuleKey) => {
    const group = resolveModulePlacement(key, modules[key])
    if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
      event.preventDefault()
      const destination = event.key === 'ArrowLeft' ? 'top' : 'more'
      if (destination !== group) void moveModule(key, destination)
    } else if (event.key === 'ArrowUp' || event.key === 'ArrowDown') {
      event.preventDefault()
      const keys = orderedCatalog
        .filter(
          (item) =>
            resolveModulePlacement(item.key as ModuleKey, modules[item.key as ModuleKey]) === group
        )
        .map((item) => item.key as ModuleKey)
      const target = keys[keys.indexOf(key) + (event.key === 'ArrowUp' ? -1 : 1)]
      if (target) void moveModule(key, group, target, event.key === 'ArrowDown')
    }
  }

  return (
    <SettingsPageFrame title={t('title')} description={t('intro')}>
      <Alert density="compact" icon="status.info" description={t('behaviorHelp')} />

      {blockedLabel ? (
        <Alert
          tone="danger"
          density="compact"
          icon="status.danger"
          title={t('blockedNotice', { module: blockedLabel })}
        />
      ) : null}

      {error ? <Alert tone="danger" density="compact" icon="status.danger" title={error} /> : null}

      {loading ? (
        <SettingsGroup title={t('groups.top')}>
          <SettingsGroupSkeleton rows={6} />
        </SettingsGroup>
      ) : (
        <div className={styles.groups}>
          <DndContext
            sensors={sensors}
            collisionDetection={(args) => {
              const collisions = pointerWithin(args)
              return collisions.some(
                (item) =>
                  args.droppableContainers.find((container) => container.id === item.id)?.data
                    .current?.key
              )
                ? collisions.filter(
                    (item) =>
                      args.droppableContainers.find((container) => container.id === item.id)?.data
                        .current?.key
                  )
                : collisions
            }}
            onDragEnd={handleDragEnd}
            accessibility={{
              screenReaderInstructions: { draggable: t('keyboardHelp') },
              announcements: {
                onDragStart: ({ active }) =>
                  t('dragStarted', { module: moduleLabel(active.id as ModuleKey) }),
                onDragOver: ({ over }) =>
                  over
                    ? t('dragOver', {
                        group: t(`groups.${over.data.current?.group as ModulePlacement}`),
                      })
                    : undefined,
                onDragEnd: () => t('dragEnded'),
                onDragCancel: () => t('dragCancelled'),
              },
            }}
          >
            <p id="module-reorder-help" className="sr-only">
              {t('keyboardHelp')}
            </p>
            {(['top', 'more'] as const).map((group) => (
              <ModuleGroup key={group} group={group} label={t(`groups.${group}`)}>
                {orderedCatalog
                  .filter(
                    (module) =>
                      resolveModulePlacement(
                        module.key as ModuleKey,
                        modules[module.key as ModuleKey]
                      ) === group
                  )
                  .map((module) => {
                    const key = module.key as ModuleKey
                    const state = modules[key]
                    const disabled = Boolean(error || loading || pendingKey || !state)
                    return (
                      <ModuleRow
                        key={key}
                        moduleKey={key}
                        group={group}
                        disabled={disabled}
                        muted={!state || !state.active || !state.show}
                        handleLabel={t('reorderLabel', { module: moduleLabel(key) })}
                        onKeyDown={(event) => handleKeyboard(event, key)}
                        icon={module.icon}
                        label={moduleLabel(key)}
                        hint={
                          <>
                            {t(`moduleDescriptions.${key}`)}
                            <span className={styles.route}>
                              {t('routeLabel')}: {module.href}
                            </span>
                            {!state ? (
                              <span className={styles.problem}>{t('stateUnavailable')}</span>
                            ) : null}
                          </>
                        }
                      >
                        <label className={styles.toggle}>
                          <span>{t(state?.show ? 'showLabel' : 'hideLabel')}</span>
                          <Switch
                            aria-label={t('visibilityEntry', { module: moduleLabel(key) })}
                            checked={state?.show ?? false}
                            disabled={disabled || state?.active === false}
                            onCheckedChange={(checked) => handleToggle(key, { show: checked })}
                          />
                        </label>
                        <label className={styles.toggle}>
                          <span>{t('activationLabel')}</span>
                          <Switch
                            aria-label={t('activationEntry', { module: moduleLabel(key) })}
                            checked={state?.active ?? false}
                            disabled={disabled}
                            onCheckedChange={(checked) =>
                              handleToggle(key, {
                                active: checked,
                                ...(checked ? {} : { show: false }),
                              })
                            }
                          />
                        </label>
                      </ModuleRow>
                    )
                  })}
              </ModuleGroup>
            ))}
          </DndContext>
        </div>
      )}

      {!loading && pluginEntries.length > 0 ? (
        <section aria-label={tPlugins('heading')}>
          <SettingsGroup
            wrapDescription
            title={tPlugins('heading')}
            description={tPlugins('description')}
          >
            {pluginEntries.map((entry) => {
              const key = pluginNavigationKey(entry.installationId)
              const label = pluginNavigationLabel(entry)
              const state = (modules as Record<string, { show?: boolean } | undefined>)[key]
              return (
                <InlineRow key={key} icon="entity.integration" label={label} wide={false}>
                  <label className={styles.toggle}>
                    <span>{tPlugins('show')}</span>
                    <Switch
                      aria-label={tPlugins('showEntry', { name: label })}
                      checked={state?.show ?? true}
                      disabled={Boolean(error || pendingKey)}
                      onCheckedChange={(checked) =>
                        handleToggle(key as ModuleKey, { show: checked })
                      }
                    />
                  </label>
                </InlineRow>
              )
            })}
          </SettingsGroup>
        </section>
      ) : null}

      {!loading && catalog.length === 0 ? (
        <EmptyState
          state="empty"
          density="compact"
          icon="entity.package"
          title={t('empty')}
          description={null}
        />
      ) : null}
    </SettingsPageFrame>
  )
}

function ModuleGroup({
  group,
  label,
  children,
}: {
  group: ModulePlacement
  label: string
  children: ReactNode
}) {
  const { setNodeRef, isOver } = useDroppable({ id: `group:${group}`, data: { group } })
  return (
    <section
      ref={setNodeRef}
      aria-label={label}
      data-module-group={group}
      data-over={isOver || undefined}
      className={styles.group}
    >
      <SettingsGroup title={label}>
        <div className={styles.rows}>{children}</div>
      </SettingsGroup>
    </section>
  )
}

function ModuleRow({
  moduleKey,
  group,
  disabled,
  muted,
  handleLabel,
  onKeyDown,
  icon,
  label,
  hint,
  children,
}: {
  moduleKey: ModuleKey
  group: ModulePlacement
  disabled: boolean
  muted: boolean
  handleLabel: string
  onKeyDown: (event: KeyboardEvent<HTMLButtonElement>) => void
  icon: SettingsRowIcon
  label: string
  hint: ReactNode
  children: ReactNode
}) {
  const {
    attributes,
    listeners,
    setNodeRef: setDragRef,
    setActivatorNodeRef,
    isDragging,
  } = useDraggable({ id: moduleKey, disabled })
  const { setNodeRef: setDropRef, isOver } = useDroppable({
    id: `row:${moduleKey}`,
    data: { group, key: moduleKey },
    disabled,
  })
  return (
    <div
      ref={(node) => {
        setDragRef(node)
        setDropRef(node)
      }}
      data-module-row={moduleKey}
      data-over={isOver || undefined}
      className={cn(styles.row, (muted || isDragging) && 'opacity-50')}
    >
      <InlineRow
        icon={icon}
        label={label}
        hint={hint}
        wide={false}
        leading={
          <span className={styles.handle}>
            <Button
              ref={setActivatorNodeRef}
              data-module-handle={moduleKey}
              variant="ghost"
              size="xs"
              iconOnly
              icon="action.drag"
              {...attributes}
              {...listeners}
              disabled={disabled}
              onKeyDown={onKeyDown}
              aria-label={handleLabel}
              aria-describedby="module-reorder-help"
            />
          </span>
        }
      >
        <div className={styles.toggles}>{children}</div>
      </InlineRow>
    </div>
  )
}
