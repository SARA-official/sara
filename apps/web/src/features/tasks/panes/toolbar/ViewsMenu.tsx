'use client'

/**
 * The Views dropdown, the active-view chip with its way out, the view options menu and the
 * Reset / Save pair (spec 4.3 and 5). It replaces the saved-view tab row.
 *
 * Which actions exist is decided by the owner of the data: an action without a callback is not
 * drawn. A host without saved views draws none of this.
 */
import { useState } from 'react'
import { useTranslations } from 'next-intl'

import {
  AlertDialog,
  AlertDialogContent,
  Button,
  Dialog,
  DialogContent,
  DialogFooter,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
  Input,
  PendingSlot,
  SaraIcon,
} from '@/design-system'

import { TASKS_LAYOUTS } from './layout'
import styles from './ViewsMenu.module.css'

export interface SavedViewTab {
  id: string
  label: string
  /** The current draft differs from what this view saved. */
  dirty?: boolean
  /** The view the reader lands on; drawn as a star. */
  isDefault?: boolean
  /** Visible only to me. Anything else is shared with the board and drawn with the shared icon. */
  isPrivate?: boolean
  onSelect: () => void
  onDuplicate?: () => void
  /** Private view: my default. Shared view: board default. The label says which. */
  onSetDefault?: () => void
  setDefaultLabel?: string
  onSave?: () => void
  /** Current explicit name, or '' when the view shows its ordinal label. Saves the new name. */
  renameValue?: string
  onRename?: (name: string) => void
  /** Label of the visibility toggle ("Make private" / "Make shared"). */
  visibilityLabel?: string
  onToggleVisibility?: () => void
  /** Confirmed archive of the view. */
  onDelete?: () => void
}

export interface SavedViewsModel {
  groupLabel: string
  dirtyLabel: string
  defaultLabel: string
  privateLabel: string
  /** Creates a private view from the current draft. Absent where the host cannot create one. */
  addLabel?: string
  onAdd?: () => void
  duplicateLabel: string
  saveLabel: string
  renameLabel: string
  deleteLabel: string
  deleteTitle: string
  deleteVerb: string
  deleteConsequence: string
  cancelLabel: string
  activeId: string | null
  busy: boolean
  tabs: readonly SavedViewTab[]
  /** Drops the unsaved draft and returns to what the view saved. */
  onReset?: () => void
  /** Leaves the active saved view for the plain layout. Absent: no clear button is drawn. */
  onLeave?: () => void
}

export function activeSavedView(model: SavedViewsModel | undefined): SavedViewTab | null {
  return model?.tabs.find((tab) => tab.id === model.activeId) ?? null
}

export function ViewsMenu({ model }: { model: SavedViewsModel }) {
  const t = useTranslations('tasks')
  const [renaming, setRenaming] = useState(false)
  const [draft, setDraft] = useState('')
  const [deleting, setDeleting] = useState(false)
  const active = activeSavedView(model)
  const sharedLabel = t('toolbar.views.shared')

  const commitRename = () => {
    setRenaming(false)
    if (active && draft.trim() !== (active.renameValue ?? '')) active.onRename?.(draft.trim())
  }

  return (
    <span className={styles.group}>
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          {/* Always the neutral white toolbar button (prototype line 355); an active view only
              puts its name in it, with the shared and unsaved marks inline. */}
          <Button
            appearance="toolbar"
            disabled={model.busy && model.tabs.length === 0}
            leadingIcon="action.structureGrouped"
            title={model.groupLabel}
            trailingIcon="action.expand"
            variant="neutral"
          >
            {active ? (
              <span className={styles.triggerLabel}>
                <span className={styles.itemLabel}>{active.label}</span>
                {active.isPrivate ? null : (
                  <span className={styles.itemMark}>
                    <SaraIcon label={sharedLabel} name="navigation.contacts" size="xs" />
                  </span>
                )}
                {active.dirty ? <span aria-label={model.dirtyLabel} className={styles.dot} role="img" /> : null}
              </span>
            ) : (
              t('toolbar.views.button')
            )}
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="start" aria-label={t('toolbar.views.menu')} collisionPadding={16} density="compact" sideOffset={6} width="md">
          <div className={styles.menuBody}>
          <p aria-hidden="true" className={styles.eyebrow}>
            {t('toolbar.views.menu')}
          </p>
          {model.tabs.length === 0 ? (
            <DropdownMenuItem disabled>{t('toolbar.views.empty')}</DropdownMenuItem>
          ) : null}
          {/* One row per view (prototype v7 lines 371-381): name, then the shared, default and
              unsaved marks inline, then a fixed check slot, so every name starts at the same x
              whether or not its row is the selected one. */}
          {model.tabs.map((tab) => (
            <DropdownMenuItem
              aria-current={tab.id === model.activeId || undefined}
              key={tab.id}
              onSelect={tab.onSelect}
            >
              <span className={styles.itemRow}>
                <span className={styles.itemLabel}>{tab.label}</span>
                {tab.isPrivate ? null : (
                  <span className={styles.itemMark}>
                    <SaraIcon label={sharedLabel} name="navigation.contacts" size="xs" />
                  </span>
                )}
                {tab.isDefault ? (
                  <span className={styles.itemMark}>
                    <SaraIcon label={model.defaultLabel} name="action.favourite" size="xs" />
                  </span>
                ) : null}
                {tab.dirty ? <span aria-label={model.dirtyLabel} className={styles.dot} role="img" /> : null}
                <span className={styles.checkSlot}>
                  {tab.id === model.activeId ? <SaraIcon decorative name="action.approve" size="xs" /> : null}
                </span>
              </span>
            </DropdownMenuItem>
          ))}
          {model.onAdd ? (
            <>
              <DropdownMenuSeparator />
              <DropdownMenuItem disabled={model.busy} icon="action.create" onSelect={model.onAdd}>
                {t('toolbar.views.new')}
              </DropdownMenuItem>
              <p className={styles.hint}>{t('toolbar.views.newHint')}</p>
            </>
          ) : null}
          </div>
        </DropdownMenuContent>
      </DropdownMenu>

      {active && model.onLeave ? (
        <Button
          aria-label={t('toolbar.views.leave', { name: active.label })}
          icon="action.close"
          iconOnly
          appearance="toolbar"
          onClick={model.onLeave}
          title={t('toolbar.views.leave', { name: active.label })}
          variant="ghost"
        />
      ) : null}

      {active && (active.onRename || active.onDuplicate || active.onToggleVisibility || active.onSetDefault || active.onDelete) ? (
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button
              aria-label={t('toolbar.views.options')}
              appearance="toolbar"
              icon="action.more"
              iconOnly
              title={t('toolbar.views.options')}
              variant="ghost"
            />
          </DropdownMenuTrigger>
          <DropdownMenuContent align="start" collisionPadding={16} density="compact" sideOffset={6} width="xs">
            {active.onRename ? (
              <DropdownMenuItem
                disabled={model.busy}
                icon="action.edit"
                onSelect={() => {
                  setDraft(active.renameValue ?? '')
                  setRenaming(true)
                }}
              >
                {model.renameLabel}
              </DropdownMenuItem>
            ) : null}
            {active.onDuplicate ? (
              <DropdownMenuItem disabled={model.busy} icon="action.copy" onSelect={active.onDuplicate}>
                {model.duplicateLabel}
              </DropdownMenuItem>
            ) : null}
            {active.onToggleVisibility ? (
              <DropdownMenuItem disabled={model.busy} icon="navigation.contacts" onSelect={active.onToggleVisibility}>
                {active.visibilityLabel}
              </DropdownMenuItem>
            ) : null}
            {active.onSetDefault ? (
              <DropdownMenuItem disabled={model.busy} icon="action.favourite" onSelect={active.onSetDefault}>
                {active.setDefaultLabel}
              </DropdownMenuItem>
            ) : null}
            {active.onDelete ? (
              <>
                <DropdownMenuSeparator />
                <DropdownMenuItem disabled={model.busy} onSelect={() => setDeleting(true)} variant="danger">
                  {model.deleteLabel}
                </DropdownMenuItem>
              </>
            ) : null}
          </DropdownMenuContent>
        </DropdownMenu>
      ) : null}

      <Dialog onOpenChange={setRenaming} open={renaming}>
        <DialogContent
          closeLabel={model.cancelLabel}
          description={model.renameLabel}
          title={t('toolbar.views.renameTitle')}
        >
          <Input
            aria-label={model.renameLabel}
            autoFocus
            onChange={(event) => setDraft(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === 'Enter') {
                event.preventDefault()
                commitRename()
              }
            }}
            value={draft}
          />
          <DialogFooter>
            <Button onClick={() => setRenaming(false)} variant="secondary">
              {model.cancelLabel}
            </Button>
            <Button onClick={commitRename}>{t('toolbar.views.renameSave')}</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <AlertDialog onOpenChange={setDeleting} open={deleting && active !== null}>
        {active ? (
          <AlertDialogContent
            cancelLabel={model.cancelLabel}
            confirmDisabled={model.busy}
            confirmLabel={model.deleteLabel}
            consequence={model.deleteConsequence}
            onConfirm={() => {
              active.onDelete?.()
              setDeleting(false)
            }}
            target={active.label}
            title={model.deleteTitle}
            verb={model.deleteVerb}
          />
        ) : null}
      </AlertDialog>
    </span>
  )
}

/**
 * The Views dropdown and the view options (···) of a native task board (spec 4.3 and 5, prototype
 * lines 350-414). Core has no saved views for native boards yet, so the menu is drawn as designed
 * and every part that needs them is marked as pending data: the view list, "New view" with its four
 * layouts, and the options of the system view (duplicate, my default, board default).
 */
export function NativeViewsMenu() {
  const t = useTranslations('tasks')
  return (
    <span className={styles.group}>
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button
            appearance="toolbar"
            leadingIcon="action.structureGrouped"
            title={t('toolbar.views.menu')}
            trailingIcon="action.expand"
            variant="neutral"
          >
            {t('toolbar.views.button')}
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="start" aria-label={t('toolbar.views.menu')} collisionPadding={16} density="compact" sideOffset={6} width="md">
          <div className={styles.menuBody}>
          <p aria-hidden="true" className={styles.eyebrow}>
            {t('toolbar.views.menu')}
          </p>
          <div className={styles.pendingList}>
            <PendingSlot variant="quiet" label={t('toolbar.views.pendingList')} />
          </div>
          <DropdownMenuSeparator />
          <p aria-hidden="true" className={styles.eyebrow}>
            {t('toolbar.views.new')}
          </p>
          <p className={styles.hint}>{t('toolbar.views.newHint')}</p>
          {TASKS_LAYOUTS.map((layout) => (
            <DropdownMenuItem disabled icon="action.create" key={layout}>
              <PendingSlot variant="quiet" inline label={t(`toolbar.layout.${layout}`)} />
            </DropdownMenuItem>
          ))}
          </div>
        </DropdownMenuContent>
      </DropdownMenu>

      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button
            aria-label={t('toolbar.views.options')}
            appearance="toolbar"
            icon="action.more"
            iconOnly
            title={t('toolbar.views.optionsTip')}
            variant="ghost"
          />
        </DropdownMenuTrigger>
        {/* German labels are longer than the prototype's English ones: 270 (md) instead of 240. */}
        <DropdownMenuContent align="start" collisionPadding={16} density="compact" sideOffset={6} width="md">
          <div className={styles.optionsBody}>
          <DropdownMenuItem disabled icon="action.copy">
            <PendingSlot variant="quiet" inline label={t('toolbar.views.duplicatePrivate')} />
          </DropdownMenuItem>
          <DropdownMenuItem disabled icon="action.favourite">
            <PendingSlot variant="quiet" inline label={t('toolbar.views.setMyDefault')} />
          </DropdownMenuItem>
          <DropdownMenuItem disabled icon="navigation.contacts">
            <PendingSlot variant="quiet" inline label={t('toolbar.views.setBoardDefault')} />
          </DropdownMenuItem>
          </div>
        </DropdownMenuContent>
      </DropdownMenu>
    </span>
  )
}

/**
 * Reset and Save view, shown while the view is dirty. Save on a view that is not saved (a system
 * layout) creates a private view; Save on a saved view overwrites it.
 */
export function ViewDirtyActions({
  model,
  dirty,
  onReset,
}: {
  model: SavedViewsModel | undefined
  dirty: boolean
  onReset?: () => void
}) {
  const t = useTranslations('tasks')
  if (!dirty) return null
  const active = activeSavedView(model)
  const reset = model?.onReset ?? onReset
  const save = active ? active.onSave : model?.onAdd
  if (!reset && !save) return null
  return (
    <span className={styles.dirty}>
      {reset ? (
        <Button onClick={reset} size="sm" variant="ghost">
          {t('toolbar.views.reset')}
        </Button>
      ) : null}
      {save ? (
        <Button
          disabled={model?.busy}
          onClick={save}
          size="sm"
          title={active ? model?.saveLabel : t('toolbar.views.saveAsNew')}
          tone="success"
          variant="secondary"
        >
          {active ? model?.saveLabel : t('toolbar.views.saveAsNew')}
        </Button>
      ) : null}
    </span>
  )
}
