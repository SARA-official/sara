'use client'

import { useState } from 'react'
import { Badge, Button, ColorSwatch, Skeleton, StateNotice } from '@/design-system'
import { LabelEditor } from './LabelEditor'
import styles from './labels.module.css'
import type { ContactLabel, LabelColor, LabelCopy, LabelMutationHandlers } from './types'

interface Props {
  labels: readonly ContactLabel[]
  copy: LabelCopy
  mutations?: LabelMutationHandlers
  loading?: boolean
  error?: string | null
  onRetry?: () => void
  /** The colour's name in the reader's language, for the accessible label and the editor. */
  colorName?: (color: LabelColor) => string
  /** A precise sentence for a refused archive, restore or reorder (Core's error code). */
  describeError?: (error: unknown) => string
}

export function LabelCatalogue({
  labels,
  copy,
  mutations = {},
  loading = false,
  error,
  onRetry,
  colorName = (color) => color,
  describeError,
}: Props) {
  const [creating, setCreating] = useState(false)
  const [editingId, setEditingId] = useState<string | null>(null)
  const [pendingId, setPendingId] = useState<string | null>(null)
  const [actionError, setActionError] = useState<string | null>(null)

  async function run(id: string, action: () => Promise<void>) {
    setPendingId(id)
    setActionError(null)
    try {
      await action()
    } catch (cause) {
      // Nothing moved or changed: say why instead of leaving the list looking saved.
      setActionError(describeError ? describeError(cause) : copy.error)
    } finally {
      setPendingId(null)
    }
  }

  const move = async (index: number, direction: -1 | 1) => {
    if (!mutations.reorder) return
    const next = labels.map((item) => item.id)
    const target = index + direction
    if (target < 0 || target >= next.length) return
    ;[next[index], next[target]] = [next[target], next[index]]
    await run(next[target], () => mutations.reorder!(next))
  }

  return (
    <section aria-busy={loading} aria-label={copy.title} className={styles.catalogue}>
      {mutations.create ? (
        <Button
          type="button"
          size="sm"
          variant="neutral"
          leadingIcon="action.create"
          aria-expanded={creating}
          onClick={() => setCreating((value) => !value)}
          disabled={loading}
        >
          {copy.create}
        </Button>
      ) : null}
      {error ? (
        <StateNotice
          kind="error"
          message={copy.error}
          action={onRetry ? { label: copy.retry, onAction: onRetry } : null}
        />
      ) : null}
      {actionError ? <StateNotice kind="error" message={actionError} /> : null}
      {creating && mutations.create ? (
        <LabelEditor
          colorName={colorName}
          describeError={describeError}
          submitLabel={copy.save}
          nameLabel={copy.name}
          colorLabel={copy.color}
          errorLabel={copy.error}
          cancelLabel={copy.cancel}
          onCancel={() => setCreating(false)}
          onSubmit={async (input) => {
            await mutations.create!(input)
            setCreating(false)
          }}
        />
      ) : null}
      {loading && !labels.length ? (
        <div role="status" aria-label={copy.loading} className={styles.skeletons}>
          <Skeleton size="lg" />
          <Skeleton size="lg" />
          <Skeleton size="lg" />
        </div>
      ) : null}
      {!loading && !labels.length ? <StateNotice kind="empty" message={copy.noLabels} /> : null}
      <ol className={styles.list}>
        {labels.map((item, index) => {
          const editing = editingId === item.id
          return (
            <li key={item.id}>
              {editing ? (
                <LabelEditor
                  label={item}
                  colorName={colorName}
                  describeError={describeError}
                  submitLabel={copy.save}
                  nameLabel={copy.name}
                  colorLabel={copy.color}
                  errorLabel={copy.error}
                  cancelLabel={copy.cancel}
                  onCancel={() => setEditingId(null)}
                  onSubmit={async ({ name, color }) => {
                    const changes = {
                      ...(name !== item.name ? { name } : {}),
                      ...(color !== item.color ? { color } : {}),
                    }
                    if (mutations.update) {
                      if (changes.name !== undefined || changes.color !== undefined)
                        await mutations.update(item.id, changes)
                    } else {
                      if (changes.name !== undefined)
                        await mutations.rename?.(item.id, changes.name)
                      if (changes.color !== undefined)
                        await mutations.recolor?.(item.id, changes.color)
                    }
                    setEditingId(null)
                  }}
                  disabled={pendingId === item.id}
                />
              ) : (
                <div className={styles.item}>
                  <div className={styles.itemText}>
                    <span
                      className={styles.itemName}
                      aria-label={`${item.name}, ${colorName(item.color)}`}
                    >
                      <ColorSwatch color={item.color} />
                      <span>{item.name}</span>
                      {item.archived ? (
                        <Badge icon={false} size="xs">
                          {copy.archived}
                        </Badge>
                      ) : null}
                    </span>
                    <span className={styles.hint}>
                      {[
                        item.contactCount !== undefined && copy.contactUsage
                          ? `${copy.contactUsage}: ${item.contactCount ?? '?'}`
                          : null,
                        item.companyCount !== undefined && copy.companyUsage
                          ? `${copy.companyUsage}: ${item.companyCount ?? '?'}`
                          : null,
                      ]
                        .filter(Boolean)
                        .join(' · ')}
                    </span>
                  </div>
                  <div className={styles.actions}>
                    <Button
                      type="button"
                      variant="neutral"
                      size="sm"
                      onClick={() => setEditingId(item.id)}
                      disabled={loading}
                    >
                      {copy.rename}
                    </Button>
                    {item.archived ? (
                      <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        onClick={() =>
                          run(item.id, () => mutations.restore?.(item.id) ?? Promise.resolve())
                        }
                        disabled={!mutations.restore || pendingId === item.id}
                      >
                        {copy.restore}
                      </Button>
                    ) : (
                      <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        onClick={() =>
                          run(item.id, () => mutations.archive?.(item.id) ?? Promise.resolve())
                        }
                        disabled={!mutations.archive || pendingId === item.id}
                      >
                        {copy.archive}
                      </Button>
                    )}
                    <span className={styles.order}>
                      <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        iconOnly
                        icon="action.moveUp"
                        aria-label={copy.moveUp}
                        title={copy.moveUp}
                        disabledLook="dimmed"
                        onClick={() => move(index, -1)}
                        disabled={!mutations.reorder || index === 0 || pendingId === item.id}
                      />
                      <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        iconOnly
                        icon="action.moveDown"
                        aria-label={copy.moveDown}
                        title={copy.moveDown}
                        disabledLook="dimmed"
                        onClick={() => move(index, 1)}
                        disabled={
                          !mutations.reorder || index === labels.length - 1 || pendingId === item.id
                        }
                      />
                    </span>
                  </div>
                </div>
              )}
            </li>
          )
        })}
      </ol>
    </section>
  )
}
