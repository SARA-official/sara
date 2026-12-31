'use client'

/**
 * The project rail (spec 2, 3, 12; prototype v7 second rail): the project switcher on top, the
 * project entries (All work, Summary, Plan, Decisions, Knowledge, Documents), the area groups,
 * "Add phase", Other work (Requests, One-offs, Routines) and People & agents at the bottom.
 *
 * A project is a task board. What the board record publishes is drawn for real (name, All work and
 * its task count). Everything the design draws that Core does not deliver yet (areas and their
 * groups, project sections, other work, people) is built in its place and size and marked as
 * pending data (PendingSlot, owner decision "b"). Entries that have no route inside the project
 * shell link to the closest existing route only where one clearly fits (Decisions, Knowledge,
 * Documents), with the outbound arrow of the prototype; the others carry the pending marker on the
 * whole entry. The rail is the WorkspaceLayout `aside`, which is not shown below 768 px; the phone
 * gets the switcher in the header instead.
 */

import type { ReactNode } from 'react'
import Link from 'next/link'
import { useTranslations } from 'next-intl'

import { Button, type IconName, PendingSlot, SaraIcon } from '@/design-system'

import { ProjectSwitcher, type ProjectSwitcherProps } from './ProjectSwitcher'
import styles from './ProjectRail.module.css'
import { ProjectLink } from '../../project/ProjectLink'

export interface ProjectRailProps {
  readonly switcher: Omit<ProjectSwitcherProps, 'subline' | 'compact'>
  /** The board's own task count (`task_count`), or null when the list publishes none. */
  readonly taskCount: number | null
  readonly onCollapse: () => void
  /** The first entry's label: "All work" on task boards, "All entries" on record boards. */
  readonly allLabel?: string
  /** A host with its own entries (an order project) draws them instead of the board's sections. */
  readonly subline?: ReactNode
  readonly entries?: ReactNode
}

export function RailEntry({
  icon,
  label,
  count,
  active = false,
  href,
  outbound = true,
  wrap = false,
}: {
  icon: IconName
  label: string
  count?: ReactNode
  active?: boolean
  href?: string
  /** False for a link that stays inside the project: no outbound arrow. */
  outbound?: boolean
  /** A name of the reader's own is shown whole, on two lines if it needs them. */
  wrap?: boolean
}) {
  const body = (
    <>
      <span className={styles.entryIcon}>
        <SaraIcon decorative name={icon} size="sm" />
      </span>
      <span className={styles.entryLabel}>{label}</span>
      {count !== undefined && count !== null ? <span className={styles.entryCount}>{count}</span> : null}
      {href && outbound ? (
        <span className={styles.entryOut}>
          <SaraIcon decorative name="field.relation" size="xs" />
        </span>
      ) : null}
    </>
  )
  if (href) {
    const EntryLink = outbound ? Link : ProjectLink
    return (
      <EntryLink aria-current={active ? 'page' : undefined} className={styles.entry} data-active={active || undefined} data-wrap={wrap || undefined} href={href}>
        {body}
      </EntryLink>
    )
  }
  return (
    <span aria-current={active ? 'page' : undefined} className={styles.entry} data-active={active || undefined}>
      {body}
    </span>
  )
}

/**
 * An entry the design draws but the product has no destination or data for yet: the row looks like
 * every other entry and only a small dashed ring beside the label marks what is missing.
 */
function PendingEntry({
  icon,
  label,
  pendingLabel,
  count,
}: {
  icon: IconName
  label: string
  pendingLabel: string
  count?: ReactNode
}) {
  return (
    <span className={styles.entry} data-pending-entry="">
      <span className={styles.entryIcon}>
        <SaraIcon decorative name={icon} size="sm" />
      </span>
      <span className={styles.entryLabelWrap}>
        <span className={styles.entryLabel}>{label}</span>
        <PendingSlot label={pendingLabel} variant="dot" />
      </span>
      {count !== undefined ? <span className={styles.entryCount}>{count}</span> : null}
    </span>
  )
}

export function ProjectRail({ switcher, taskCount, onCollapse, allLabel, subline, entries }: ProjectRailProps) {
  const t = useTranslations('tasks')
  const pendingCount = <PendingSlot label={t('pending.count')} variant="dot" />

  return (
    <div className={styles.rail} data-sara-tasks-project-rail>
      <div className={styles.head}>
        <ProjectSwitcher
          {...switcher}
          subline={subline ?? <PendingSlot inline label={t('pending.areas')} variant="quiet" />}
        />
        <Button
          appearance="toolbar"
          aria-label={t('rail.collapse')}
          icon="action.closeLeftPanel"
          iconOnly
          onClick={onCollapse}
          title={t('rail.collapse')}
          variant="ghost"
        />
      </div>

      {entries ? <nav aria-label={t('rail.label')} className={styles.scroll}>{entries}</nav> : <>
      <nav aria-label={t('rail.label')} className={styles.scroll}>
        <div className={styles.list}>
          <RailEntry
            active
            count={taskCount === null ? undefined : taskCount}
            icon="navigation.overview"
            label={allLabel ?? t('rail.allWork')}
          />
          <PendingEntry icon="status.info" label={t('rail.summary')} pendingLabel={t('pending.section')} />
          <PendingEntry icon="entity.file" label={t('rail.plan')} pendingLabel={t('pending.section')} />
          <RailEntry count={pendingCount} href="/decide" icon="navigation.decisions" label={t('rail.decisions')} />
          <RailEntry count={pendingCount} href="/notes" icon="navigation.knowledgeBase" label={t('rail.knowledge')} />
          <RailEntry count={pendingCount} href="/dam" icon="navigation.files" label={t('rail.documents')} />
        </div>

        {/* Areas and their groups ("phases"): Core has none yet. One group drawn in place. */}
        <div className={styles.groupHead}>
          <span className={styles.groupLabel}>
            <PendingSlot inline label={t('pending.phase')} variant="quiet" />
          </span>
          <span className={styles.groupCount}>{pendingCount}</span>
        </div>
        <div className={styles.areaRow}>
          <span aria-hidden="true" className={styles.areaDot} />
          <PendingSlot inline label={t('pending.areaList')} variant="quiet" />
        </div>
        <span className={styles.addPhase}>
          <SaraIcon decorative name="action.create" size="xs" />
          <span>{t('rail.addPhase')}</span>
          <PendingSlot label={t('pending.section')} variant="dot" />
        </span>

        <div className={styles.groupHead} data-other>
          <span className={styles.groupLabel}>{t('rail.otherWork')}</span>
          <span className={styles.groupCount}>{pendingCount}</span>
        </div>
        <div className={styles.list}>
          <PendingEntry icon="navigation.inbox" label={t('rail.requests')} pendingLabel={t('pending.section')} />
          <PendingEntry icon="field.select" label={t('rail.oneOffs')} pendingLabel={t('pending.section')} />
          <PendingEntry icon="action.refresh" label={t('rail.routines')} pendingLabel={t('pending.section')} />
        </div>
      </nav>

      <div className={styles.foot}>
        <PendingEntry
          count={pendingCount}
          icon="navigation.contacts"
          label={t('rail.people')}
          pendingLabel={t('pending.people')}
        />
      </div>
      </>}
    </div>
  )
}
