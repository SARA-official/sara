'use client'

import Link from 'next/link'
import { useEffect, useMemo } from 'react'
import {
  Badge,
  Button,
  Card,
  PageHeader,
  Skeleton,
  toast,
} from '@/design-system'
import { LAUNCHER_UTILITY_ROUTES, type LauncherRouteItem } from '@/lib/launcher/catalog'
import type { ModuleKey, ModuleState } from '@/lib/modules/catalog'
import styles from './LauncherPage.module.css'
import { LauncherProvider, useLauncherData } from './LauncherProvider'

function moduleStateLabel(moduleState: ModuleState): 'visible' | 'hidden' | 'locked' {
  if (moduleState.active === false) return 'locked'
  if (moduleState.show === false) return 'hidden'
  return 'visible'
}

/** The shared card of a route: mark, name, what it is for, its state, and the way in. */
function RouteCard({
  icon: Icon,
  title,
  description,
  state,
  marks,
  actions,
}: {
  icon: LauncherRouteItem['icon']
  title: string
  description: string
  state: React.ReactNode
  marks: React.ReactNode
  actions: React.ReactNode
}) {
  return (
    <Card>
      <div className={styles.card}>
        <div className={styles.head}>
          <span className={styles.mark} aria-hidden="true">
            <Icon className={styles.glyph} />
          </span>
          <h3 className={styles.name}>{title}</h3>
          {state}
        </div>
        <p className={styles.description}>{description}</p>
        <div className={styles.foot}>
          <span className={styles.marks}>{marks}</span>
          <span className={styles.actions}>{actions}</span>
        </div>
      </div>
    </Card>
  )
}

function LauncherModuleCard({
  keyName,
  label,
  href,
  description,
  icon,
  moduleState,
}: {
  keyName: ModuleKey
  label: string
  href: string
  description: string
  icon: LauncherRouteItem['icon']
  moduleState: ModuleState
}) {
  const state = moduleStateLabel(moduleState)

  return (
    <RouteCard
      icon={icon}
      title={label}
      description={description}
      state={
        state === 'locked' ? (
          <Badge size="xs" tone="danger" icon="action.lock">
            Locked
          </Badge>
        ) : state === 'hidden' ? (
          <Badge size="xs" icon="action.hideContext">
            Hidden
          </Badge>
        ) : (
          <Badge size="xs" tone="success">
            Visible
          </Badge>
        )
      }
      marks={
        <>
          <Badge size="xs" variant="ghost" icon="action.structureGrouped">
            Module
          </Badge>
          {state === 'hidden' ? (
            <Badge size="xs" variant="ghost" icon={false}>
              Hidden from sidebar
            </Badge>
          ) : null}
        </>
      }
      actions={
        <>
          {state === 'locked' ? (
            <Button asChild size="sm" variant="ghost">
              <Link href={`/settings/modules?blocked=${encodeURIComponent(keyName)}`}>
                Activate in Modules
              </Link>
            </Button>
          ) : null}
          <Button asChild size="sm" variant="secondary" trailingIcon="navigation.forward">
            <Link href={href}>Open</Link>
          </Button>
        </>
      }
    />
  )
}

function LauncherUtilityCard({ item }: { item: LauncherRouteItem }) {
  return (
    <RouteCard
      icon={item.icon}
      title={item.label}
      description={item.description}
      state={
        <Badge size="xs" icon={false}>
          {item.badge}
        </Badge>
      }
      marks={
        <Badge size="xs" variant="ghost" icon="navigation.monitoring">
          Utility route
        </Badge>
      }
      actions={
        <Button asChild size="sm" variant="secondary" trailingIcon="navigation.external">
          <Link href={item.href}>Open</Link>
        </Button>
      }
    />
  )
}

function SectionTitle({ eyebrow, title, description }: { eyebrow: string; title: string; description: string }) {
  return (
    <div className={styles.sectionTitle}>
      <p className={styles.eyebrow}>{eyebrow}</p>
      <h2 className={styles.sectionName}>{title}</h2>
      <p className={styles.description}>{description}</p>
    </div>
  )
}

/** The page's own shape while the module states are read: two header lines and the cards. */
function LauncherSkeleton() {
  return (
    <div className={styles.page} role="status" aria-busy="true" aria-label="Loading Launcher">
      <Skeleton className={styles.titlePlaceholder} />
      <div className={styles.modules}>
        {Array.from({ length: 9 }, (_, index) => (
          <Skeleton key={index} className={styles.cardPlaceholder} />
        ))}
      </div>
    </div>
  )
}

export function LauncherPage() {
  const { catalog, modules, order, loading, error } = useLauncherData()

  const moduleCounts = useMemo(() => {
    const moduleKeys = order.length > 0 ? order : catalog.map((item) => item.key as ModuleKey)
    let visible = 0
    let hidden = 0
    let locked = 0

    for (const key of moduleKeys) {
      const state = modules[key]
      if (state?.active === false) {
        locked += 1
      } else if (state?.show === false) {
        hidden += 1
      } else {
        visible += 1
      }
    }

    return { visible, hidden, locked }
  }, [catalog, modules, order])

  // The cards then stand on their defaults; the message says why.
  useEffect(() => {
    if (error) toast.error({ title: error })
  }, [error])

  if (loading) return <LauncherSkeleton />

  return (
    <div className={styles.page}>
      <PageHeader
        title="Launcher"
        description="Browse the workspace in one glance. Active modules open normally, hidden modules stay accessible, and locked modules point back to activation."
        actions={
          <>
            <Button asChild size="sm" variant="neutral" trailingIcon="navigation.external">
              <Link href="/">Start</Link>
            </Button>
            <Button asChild size="sm" variant="neutral" trailingIcon="navigation.external">
              <Link href="/settings/modules">Modules</Link>
            </Button>
            <Button asChild size="sm" variant="neutral" trailingIcon="navigation.external">
              <Link href="/operations">Dashboard</Link>
            </Button>
          </>
        }
      />
      <div className={styles.marks}>
        <Badge size="sm" icon={false}>
          {moduleCounts.visible} visible
        </Badge>
        <Badge size="sm" icon={false}>
          {moduleCounts.hidden} hidden
        </Badge>
        <Badge size="sm" icon={false}>
          {moduleCounts.locked} locked
        </Badge>
      </div>

      <section className={styles.section}>
        <SectionTitle
          eyebrow="Modules"
          title="Canonical routes"
          description="Module cards follow tenant order and state. Hidden modules are still open. Locked modules guide users to Settings / Modules."
        />
        <div className={styles.modules}>
          {catalog.map((item) => (
            <LauncherModuleCard
              key={item.key}
              keyName={item.key as ModuleKey}
              label={item.label}
              href={item.href}
              description={item.description}
              icon={item.icon}
              moduleState={modules[item.key as ModuleKey]}
            />
          ))}
        </div>
      </section>

      <section className={styles.section}>
        <SectionTitle
          eyebrow="Utilities"
          title="Support routes"
          description="Secondary routes stay visible here even when they are not part of the module menu."
        />
        <div className={styles.utilities}>
          {LAUNCHER_UTILITY_ROUTES.map((item) => (
            <LauncherUtilityCard key={item.key} item={item} />
          ))}
        </div>
      </section>
    </div>
  )
}

export default function LauncherPageShell() {
  return (
    <LauncherProvider>
      <LauncherPage />
    </LauncherProvider>
  )
}
