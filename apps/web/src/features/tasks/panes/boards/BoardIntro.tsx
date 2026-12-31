'use client'

/**
 * What a board says about itself under its title: where it belongs ("Part of <initiative or goal>")
 * and its description, clamped to two lines. Both come from the board record; a board that has
 * neither draws nothing, and nothing here is a placeholder. Status, members and the share action of
 * the reference are not drawn: the board record carries no data for them.
 */

import { useTranslations } from 'next-intl'

import styles from './BoardIntro.module.css'

export function BoardIntro({
  description,
  partOf,
}: {
  readonly description: string | null
  readonly partOf: string | null
}) {
  const t = useTranslations('tasks')
  const text = description?.trim() || null
  const parent = partOf?.trim() || null
  if (!text && !parent) return null
  return (
    <div className={styles.intro} data-sara-tasks-board-intro>
      {parent ? <p className={styles.partOf}>{t('boardIntro.partOf', { name: parent })}</p> : null}
      {text ? <p className={styles.description}>{text}</p> : null}
    </div>
  )
}
