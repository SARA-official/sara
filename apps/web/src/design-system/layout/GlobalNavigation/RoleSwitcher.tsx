'use client'

import * as React from 'react'

import { SaraIcon } from '../../icons/SaraIcon'
import {
  Command,
  CommandEmpty,
  CommandInput,
  CommandItem,
  CommandList,
  CommandSeparator,
} from '../../primitives/Command'
import { Popover, PopoverContent, PopoverTrigger } from '../../primitives/Popover'
import styles from './GlobalNavigation.module.css'
import { NavigationLink } from './NavigationLink'

/**
 * `all` is the view across every role, `unassigned` the system role for work that belongs to none.
 * Both are drawn apart from the reader's own roles: an outlined tile and a divider.
 */
export type RoleSwitcherOptionKind = 'all' | 'role' | 'unassigned'

export interface RoleSwitcherOption {
  id: string
  name: string
  /** The second line of the row. Left out, the row is a single line. */
  description?: string | null
  kind?: RoleSwitcherOptionKind
}

export interface RoleSwitcherCopy {
  /** Names the control: "Switch role". The trigger adds the current role to it. */
  label: string
  searchLabel: string
  searchPlaceholder: string
  /** The key that closes the menu, shown as a keycap beside the search field. */
  escapeKey: string
  keyboardHint: string
  noMatch: (query: string) => string
  loading: string
  error: string
  retry: string
  /** Shown under "All roles" when the workspace has no role yet. */
  empty: string
  manage: string
}

export interface RoleSwitcherProps {
  copy: RoleSwitcherCopy
  options: readonly RoleSwitcherOption[]
  value: string
  onValueChange: (id: string) => void
  loading?: boolean
  disabled?: boolean
  /** Background verification without replacing the last known role label. */
  busy?: boolean
  error?: boolean
  onRetry?: () => void
  /** Where "Manage roles" leads. Without a destination the action is not drawn. */
  manageHref?: string
}

const ROLE_TONES = ['ink', 'accent', 'stone'] as const

/** Two capitals: the first letters of the first two words, or of a single word its first two. */
export function roleMonogram(name: string): string {
  const words = name
    .split(/\s+/u)
    .map((word) => word.replace(/[^\p{L}\p{N}]/gu, ''))
    .filter(Boolean)
  const letters =
    words.length >= 2
      ? `${Array.from(words[0])[0] ?? ''}${Array.from(words[1])[0] ?? ''}`
      : Array.from(words[0] ?? '')
          .slice(0, 2)
          .join('')
  return letters.toLocaleUpperCase()
}

/** Matches on what the row shows — name and description — never on the option's id. */
function matchRole(_value: string, search: string, keywords?: string[]): number {
  const needle = search.trim().toLocaleLowerCase()
  if (!needle) return 1
  return (keywords ?? []).join(' ').toLocaleLowerCase().includes(needle) ? 1 : 0
}

function RoleTile({
  option,
  tone,
  size,
}: {
  option: RoleSwitcherOption
  tone: (typeof ROLE_TONES)[number]
  size: 'trigger' | 'row'
}) {
  const kind = option.kind ?? 'role'
  return (
    <span
      className={styles.roleTile}
      data-size={size}
      data-kind={kind}
      data-tone={kind === 'role' ? tone : undefined}
      aria-hidden="true"
    >
      {kind === 'all' ? (
        <SaraIcon name="action.structureGrouped" size={size === 'row' ? 'sm' : 'xs'} decorative />
      ) : kind === 'unassigned' ? (
        '–'
      ) : (
        roleMonogram(option.name)
      )}
    </span>
  )
}

/**
 * The role ("hat") switcher at the top of the sidebar.
 *
 * One trigger in two widths — tile, name and chevrons when the sidebar is open, the tile alone on
 * the collapsed rail — with the same height in both, so nothing below it moves when the sidebar is
 * toggled. The rail form is pure CSS (`.root[data-collapsed]`), which keeps this component free of
 * a `collapsed` prop the caller could get out of step with the frame.
 */
export function RoleSwitcher({
  copy,
  options,
  value,
  onValueChange,
  loading = false,
  disabled = false,
  busy = false,
  error = false,
  onRetry,
  manageHref,
}: RoleSwitcherProps) {
  const [open, setOpen] = React.useState(false)
  const [query, setQuery] = React.useState('')

  const tones = React.useMemo(() => {
    const byId = new Map<string, (typeof ROLE_TONES)[number]>()
    let index = 0
    for (const option of options) {
      if ((option.kind ?? 'role') !== 'role') continue
      byId.set(option.id, ROLE_TONES[index % ROLE_TONES.length])
      index += 1
    }
    return byId
  }, [options])

  const current = options.find((option) => option.id === value) ?? options[0] ?? null
  const currentName = loading ? copy.loading : (current?.name ?? copy.label)
  const hasRoles = options.some((option) => (option.kind ?? 'role') !== 'all')

  React.useEffect(() => {
    if (disabled) setOpen(false)
  }, [disabled])

  const changeOpen = (next: boolean) => {
    setOpen(next)
    if (!next) setQuery('')
  }

  return (
    <Popover open={open} onOpenChange={changeOpen}>
      <PopoverTrigger asChild>
        <button
          type="button"
          className={styles.roleTrigger}
          disabled={disabled}
          aria-label={`${copy.label}: ${currentName}`}
          aria-busy={loading || busy || undefined}
          title={currentName}
          data-invalid={error || undefined}
        >
          {current ? (
            <RoleTile option={current} tone={tones.get(current.id) ?? 'ink'} size="trigger" />
          ) : null}
          <span className={styles.roleName}>{currentName}</span>
          <span className={styles.roleChevron} aria-hidden="true">
            <SaraIcon
              name={error ? 'status.danger' : 'action.switchWorkspace'}
              size="xs"
              decorative
            />
          </span>
        </button>
      </PopoverTrigger>
      <PopoverContent
        align="start"
        side="bottom"
        sideOffset={4}
        collisionPadding={8}
        aria-label={copy.label}
        className={styles.rolePopover}
      >
        <Command label={copy.searchLabel} className={styles.roleCommand} filter={matchRole}>
          <div className={styles.roleSearch}>
            <CommandInput
              value={query}
              onValueChange={setQuery}
              placeholder={copy.searchPlaceholder}
            />
            <kbd className={styles.roleEscape} aria-hidden="true">
              {copy.escapeKey}
            </kbd>
          </div>
          <CommandList className={styles.roleList}>
            <CommandEmpty className={styles.roleEmpty}>{copy.noMatch(query.trim())}</CommandEmpty>
            {options.map((option, index) => {
              const kind = option.kind ?? 'role'
              const selected = option.id === current?.id
              const previousKind = index > 0 ? (options[index - 1].kind ?? 'role') : null
              return (
                <React.Fragment key={option.id}>
                  {previousKind === 'all' || (kind === 'unassigned' && index > 0) ? (
                    <CommandSeparator className={styles.roleSeparator} />
                  ) : null}
                  <CommandItem
                    disabled={disabled}
                    value={option.id}
                    keywords={[option.name, option.description ?? '']}
                    className={styles.roleOption}
                    data-checked={selected || undefined}
                    onSelect={() => {
                      changeOpen(false)
                      if (!selected) onValueChange(option.id)
                    }}
                  >
                    <RoleTile option={option} tone={tones.get(option.id) ?? 'ink'} size="row" />
                    <span className={styles.roleOptionText}>
                      <span className={styles.roleOptionName}>{option.name}</span>
                      {option.description ? (
                        <span className={styles.roleOptionMeta}>{option.description}</span>
                      ) : null}
                    </span>
                    <span className={styles.roleCheck} aria-hidden="true">
                      {selected ? <SaraIcon name="action.approve" size="sm" decorative /> : null}
                    </span>
                  </CommandItem>
                </React.Fragment>
              )
            })}
            {loading ? (
              <p className={styles.roleStatus} role="status">
                {copy.loading}
              </p>
            ) : error ? (
              <div className={styles.roleStatus} role="alert">
                <span>{copy.error}</span>
                {onRetry ? (
                  <button type="button" className={styles.roleRetry} onClick={onRetry}>
                    <SaraIcon name="action.retry" size="xs" decorative />
                    {copy.retry}
                  </button>
                ) : null}
              </div>
            ) : !hasRoles && !query.trim() ? (
              <p className={styles.roleStatus} role="status">
                {copy.empty}
              </p>
            ) : null}
          </CommandList>
          <div className={styles.roleFooter}>
            <span className={styles.roleHint}>{copy.keyboardHint}</span>
            {manageHref ? (
              <NavigationLink
                href={manageHref}
                className={styles.roleManage}
                onClick={() => changeOpen(false)}
              >
                <SaraIcon name="navigation.settings" size="xs" decorative />
                {copy.manage}
              </NavigationLink>
            ) : null}
          </div>
        </Command>
      </PopoverContent>
    </Popover>
  )
}
