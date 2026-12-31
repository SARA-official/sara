'use client'

/**
 * The keyboard path, first-class (OD-2, G4 4.8).
 *
 * Native HTML5 drag is pointer-only by construction: there is no key that starts a `dragstart`.
 * That is not a gap to apologise for in a caption, it is the reason this control exists. Every card
 * carries it, it remains in the tab order and is always visible on touch, and it issues the same
 * `onMoveTask` a drop issues — one command, two gestures, no second code path that can drift.
 *
 * Three properties are the evidence rows, and each is a line of code rather than a claim:
 *
 * - **Discoverable.** A visible trigger on every card, with a translated accessible name that names
 *   the card it moves ("Move Draft the offer"), not a bare "More".
 * - **Explained.** `aria-keyshortcuts` states the key to the machine and `aria-describedby` points at
 *   the sentence in the board's expandable keyboard help.
 * - **Operable end to end.** The trigger opens on ⏎/Space/↓ because it is a real button and a real
 *   Radix menu; the items are `menuitem`s reachable by arrow keys; Esc closes and returns focus.
 *
 * The menu offers the four lanes that are not this card's own. Moving a card to the lane it is
 * already in is not a move, and an inert item in a five-item menu is a target a keyboard user has
 * to skip past every single time.
 *
 * No `position` is passed. A keyboard move has no drop index, and inventing one — "the top of the
 * lane", say — would be the surface claiming an order the backend has nowhere to store. The card
 * lands where the server's sort puts it, which is what happens to a dragged card at reconciliation
 * anyway.
 */

import { useTranslations } from 'next-intl'

import { STATUS_TRANSLATION_KEY } from '@sara/contracts'

import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
  SaraIcon,
} from '@/design-system'

import { BOARD_COLUMN_KEYS, type BoardColumnKey } from '../../model/board-model'
import styles from './TaskCard.module.css'

/** The key the board prints and this control answers to. One letter, one place. */
export const TASK_MOVE_MENU_KEY = 'm'

export interface TaskMoveMenuProps<Status extends string = BoardColumnKey> {
  options?: readonly { key: Status; label: string; section?: string }[]
  /** The targets listed in the menu itself under headings, not in submenus (a phone has no room beside it). */
  flat?: boolean
  /** Names of the menus that targets with a `section` are grouped under. */
  sectionLabels?: Readonly<Record<string, string>>
  moveDisabled?: boolean
  taskId: string
  title: string
  /** The lane the card is in now. It is not offered as a target. */
  currentStatus: Status
  open: boolean
  onOpenChange: (open: boolean) => void
  onMoveTask: (taskId: string, toStatus: Status, position?: number) => void
  /** The sentence in the board's expandable keyboard help. */
  hintId: string
  /** Selection from the menu: on touch the card's selection mark only shows once selecting. */
  selected?: boolean
  onToggleSelected?: () => void
}

export function TaskMoveMenu<Status extends string = BoardColumnKey>({
  options,
  flat = false,
  sectionLabels,
  moveDisabled = false,
  taskId,
  title,
  currentStatus,
  open,
  onOpenChange,
  onMoveTask,
  hintId,
  selected = false,
  onToggleSelected,
}: TaskMoveMenuProps<Status>) {
  const t = useTranslations('tasks')
  const root = useTranslations()

  const targets: readonly { key: Status; label: string; section?: string }[] = (
    options ??
    BOARD_COLUMN_KEYS.map((key) => ({
      key: key as Status,
      label: root(STATUS_TRANSLATION_KEY[key]),
    }))
  ).filter((option) => option.key !== currentStatus)
  const sectionOf = (option: { section?: string }) => option.section
  const plain = targets.filter((option) => sectionOf(option) === undefined)
  const sections = [...new Set(targets.map(sectionOf).filter((name): name is string => name !== undefined))]

  return (
    <DropdownMenu modal={false} onOpenChange={onOpenChange} open={open}>
      <DropdownMenuTrigger
        aria-describedby={hintId}
        aria-keyshortcuts={TASK_MOVE_MENU_KEY}
        aria-label={t('board.moveTrigger', { title })}
        title={t('board.moveTrigger', { title })}
        className={styles.moveTrigger}
        variant="ghost"
      >
        <SaraIcon decorative name="action.more" size="sm" />
      </DropdownMenuTrigger>

      <DropdownMenuContent
        aria-label={t('board.moveTrigger', { title })}
        className={styles.moveMenu}
      >
        {flat ? (
          <>
            {plain.length > 0 ? <DropdownMenuLabel>{t('board.moveTo')}</DropdownMenuLabel> : null}
            {plain.map((option) => (
              <DropdownMenuItem className={styles.moveItem} disabled={moveDisabled} key={option.key} onSelect={() => onMoveTask(taskId, option.key)}>
                {option.label}
              </DropdownMenuItem>
            ))}
            {sections.map((section) => (
              <div key={section}>
                <DropdownMenuSeparator />
                <DropdownMenuLabel>{sectionLabels?.[section] ?? section}</DropdownMenuLabel>
                {targets
                  .filter((option) => sectionOf(option) === section)
                  .map((option) => (
                    <DropdownMenuItem className={styles.moveItem} disabled={moveDisabled} key={option.key} onSelect={() => onMoveTask(taskId, option.key)}>
                      {option.label}
                    </DropdownMenuItem>
                  ))}
              </div>
            ))}
          </>
        ) : null}
        {!flat && plain.length > 0 ? (
          <DropdownMenuSub>
            <DropdownMenuSubTrigger className={styles.moveItem} disabled={moveDisabled}>
              {t('board.moveTo')}
            </DropdownMenuSubTrigger>
            <DropdownMenuSubContent>
              {plain.map((option) => (
                <DropdownMenuItem
                  className={styles.moveItem}
                  key={option.key}
                  onSelect={() => onMoveTask(taskId, option.key)}
                >
                  {option.label}
                </DropdownMenuItem>
              ))}
            </DropdownMenuSubContent>
          </DropdownMenuSub>
        ) : null}
        {(flat ? [] : sections).map((section) => (
          <DropdownMenuSub key={section}>
            <DropdownMenuSubTrigger className={styles.moveItem} disabled={moveDisabled}>
              {sectionLabels?.[section] ?? section}
            </DropdownMenuSubTrigger>
            <DropdownMenuSubContent>
              {targets
                .filter((option) => sectionOf(option) === section)
                .map((option) => (
                  <DropdownMenuItem
                    className={styles.moveItem}
                    key={option.key}
                    onSelect={() => onMoveTask(taskId, option.key)}
                  >
                    {option.label}
                  </DropdownMenuItem>
                ))}
            </DropdownMenuSubContent>
          </DropdownMenuSub>
        ))}
        {onToggleSelected ? (
          <>
            <DropdownMenuSeparator />
            <DropdownMenuItem className={styles.moveItem} onSelect={onToggleSelected}>
              {t(selected ? 'board.deselectCard' : 'board.selectCard')}
            </DropdownMenuItem>
          </>
        ) : null}
      </DropdownMenuContent>
    </DropdownMenu>
  )
}
