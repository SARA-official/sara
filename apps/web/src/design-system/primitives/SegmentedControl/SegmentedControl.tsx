'use client'

import * as React from 'react'

import { SaraIcon } from '../../icons'
import type { IconName } from '../../icons'
import { cn } from '../../utilities/cn'
import { keepInList } from '../../utilities/revealInList'
import type { BasePrimitiveProps } from '../_contract'
import styles from './SegmentedControl.module.css'

export type SegmentedControlSemantics = 'radiogroup' | 'tablist' | 'group'
/**
 * `compact` (2026-12-03, Boards v7 layout switch): borderless hover-fill track with 2 px padding and gap,
 * 9 px radius; segments 26 px tall and 30 px wide when icon only (15 px glyph), 7 px radius; the selected one
 * white with a hairline shadow. Fine pointers drop the 44 px minimum width; touch keeps it.
 */
export type SegmentedControlSize = 'sm' | 'md' | 'compact'

export interface SegmentedControlOption {
  value: string
  label: React.ReactNode
  /** Optional leading glyph from the icon registry. */
  icon?: IconName
  disabled?: boolean
  /** Required when `label` is empty (icon only option). */
  ariaLabel?: string
  /** Native hover hint of this option (the v7 layout switch names each icon this way). */
  title?: string
  /** Number after the label (already formatted), quiet and tabular. */
  count?: number | string
  /** Full sentence for the count ("12 open"): tooltip and what is read aloud instead of the digits. */
  countLabel?: string
  /** Id of a sentence that explains this option; announced together with it. */
  describedBy?: string
  /** `tablist` only: id of this tab and the panel it controls. */
  id?: string
  controls?: string
}

export interface SegmentedControlProps extends BasePrimitiveProps {
  /** Accessible name of the whole group. */
  label?: string
  /** Id of a visible heading that names the group, instead of `label`. */
  labelledBy?: string
  options: readonly SegmentedControlOption[]
  value: string
  onValueChange: (value: string) => void
  /** The chosen option was pressed again (jump back to today, to page 1). Without it a second press does nothing. */
  onReselect?: (value: string) => void
  /**
   * `radiogroup` (default): a setting with one choice. `tablist`: switches a view, pair with
   * tabpanels. `group`: toggle buttons with `aria-pressed`, every option is a tab stop.
   */
  semantics?: SegmentedControlSemantics
  size?: SegmentedControlSize
  /** Stretch the track and share the width between the options. */
  fullWidth?: boolean
  /**
   * What happens when the options are wider than the parent. `scroll`: the track scrolls inside itself and keeps the
   * selected option in view. `wrap`: under 768 px the options stand in two equal columns. Default: neither.
   */
  narrow?: 'scroll' | 'wrap'
  disabled?: boolean
}

const ROLES = {
  radiogroup: { list: 'radiogroup', item: 'radio' },
  tablist: { list: 'tablist', item: 'tab' },
  group: { list: 'group', item: undefined },
} as const

export const SegmentedControl = React.forwardRef<HTMLDivElement, SegmentedControlProps>(
  function SegmentedControl(
    {
      className,
      'data-testid': testId,
      disabled = false,
      fullWidth = false,
      label,
      labelledBy,
      narrow,
      onReselect,
      onValueChange,
      options,
      semantics = 'radiogroup',
      size = 'md',
      value,
    },
    ref
  ) {
    const itemRefs = React.useRef<Array<HTMLButtonElement | null>>([])
    const roles = ROLES[semantics]
    const roving = semantics !== 'group'
    const isEnabled = (option: SegmentedControlOption) => !disabled && !option.disabled
    const selectedIndex = options.findIndex((option) => option.value === value)
    const tabStopIndex =
      selectedIndex >= 0 && isEnabled(options[selectedIndex]!)
        ? selectedIndex
        : options.findIndex(isEnabled)

    // Start over when the options themselves change; a changed width alone is watched by keepInList.
    const optionKeys = options.map((option) => option.value).join('|')
    React.useEffect(() => {
      if (narrow !== 'scroll' || selectedIndex < 0) return
      const item = itemRefs.current[selectedIndex]
      return keepInList(item?.parentElement, item)
    }, [narrow, selectedIndex, optionKeys])

    const move = (from: number, step: 1 | -1 | 'first' | 'last') => {
      const count = options.length
      let index = from
      if (step === 'first' || step === 'last') {
        index = step === 'first' ? -1 : count
        step = step === 'first' ? 1 : -1
      }
      for (let tries = 0; tries < count; tries += 1) {
        index = (index + step + count) % count
        const option = options[index]
        if (option && isEnabled(option)) {
          itemRefs.current[index]?.focus()
          onValueChange(option.value)
          return
        }
      }
    }

    const onKeyDown = (event: React.KeyboardEvent<HTMLButtonElement>, index: number) => {
      if (!roving) return
      const rtl = getComputedStyle(event.currentTarget).direction === 'rtl'
      const forward = rtl ? 'ArrowLeft' : 'ArrowRight'
      const backward = rtl ? 'ArrowRight' : 'ArrowLeft'
      if (event.key === forward || event.key === 'ArrowDown') move(index, 1)
      else if (event.key === backward || event.key === 'ArrowUp') move(index, -1)
      else if (event.key === 'Home') move(index, 'first')
      else if (event.key === 'End') move(index, 'last')
      else return
      event.preventDefault()
    }

    return (
      <div
        ref={ref}
        role={roles.list}
        aria-label={labelledBy ? undefined : label}
        aria-labelledby={labelledBy}
        data-narrow={narrow}
        aria-disabled={disabled || undefined}
        data-size={size}
        data-semantics={semantics}
        data-full-width={fullWidth || undefined}
        data-disabled={disabled || undefined}
        data-testid={testId}
        className={cn(styles.track, className)}
      >
        {options.map((option, index) => {
          const selected = option.value === value
          const enabled = isEnabled(option)
          const iconOnly =
            Boolean(option.icon) &&
            (option.label === null || option.label === undefined || option.label === false || option.label === '')
          return (
            <button
              key={option.value}
              ref={(node) => {
                itemRefs.current[index] = node
              }}
              type="button"
              role={roles.item}
              id={semantics === 'tablist' ? option.id : undefined}
              aria-controls={semantics === 'tablist' ? option.controls : undefined}
              aria-checked={semantics === 'radiogroup' ? selected : undefined}
              aria-selected={semantics === 'tablist' ? selected : undefined}
              aria-pressed={semantics === 'group' ? selected : undefined}
              aria-label={option.ariaLabel}
              aria-describedby={option.describedBy}
              title={option.title ?? option.countLabel}
              disabled={!enabled}
              tabIndex={roving ? (index === tabStopIndex ? 0 : -1) : undefined}
              data-state={selected ? 'selected' : 'idle'}
              data-icon-only={iconOnly || undefined}
              className={styles.option}
              onKeyDown={(event) => onKeyDown(event, index)}
              onClick={() => {
                if (selected) onReselect?.(option.value)
                else onValueChange(option.value)
              }}
            >
              {option.icon ? <SaraIcon decorative name={option.icon} size="xs" /> : null}
              {option.label}
              {option.count !== undefined ? (
                <>
                  <span className={styles.count} aria-hidden={option.countLabel ? true : undefined}>
                    {option.count}
                  </span>
                  {option.countLabel ? <span className="sr-only">{option.countLabel}</span> : null}
                </>
              ) : null}
            </button>
          )
        })}
      </div>
    )
  }
)
