'use client'

import { Command as CommandPrimitive } from 'cmdk'
import * as React from 'react'

import { SaraIcon } from '../../icons'
import { cn } from '../../utilities'
import type { BasePrimitiveProps } from '../_contract'
import { Dialog, DialogContent } from '../Dialog'
import styles from './Command.module.css'

export const COMMAND_SHORTCUT = {
  altKey: true,
  code: 'KeyK',
  key: 'k',
  shiftKey: true,
} as const

export interface CommandShortcutBinding {
  altKey: boolean
  code: string
  key: string
  shiftKey: boolean
}

export type CommandDensity = 'default' | 'compact'

export interface CommandProps
  extends
    Omit<React.ComponentPropsWithoutRef<typeof CommandPrimitive>, 'className' | 'label'>,
    BasePrimitiveProps {
  keyboardHelp?: React.ReactNode
  label: string
  /**
   * Row density (2026-12-03, Boards v7). `compact` draws dense desktop rows: 7/9 px padding, 9 px gap,
   * 8 px radius, 12.5 px regular text, quiet hover fill, eyebrow group headings, about 30 px tall.
   * A coarse pointer keeps the 44 px row. Default is unchanged.
   */
  density?: CommandDensity
  /** `bare`: no frame, shadow or ground of its own, for a host that already is the panel (flush popover, sheet, drawer). */
  appearance?: 'panel' | 'bare'
  resultCount?: number
  resultCountLabel?: (count: number) => string
}

export const Command = React.forwardRef<React.ElementRef<typeof CommandPrimitive>, CommandProps>(
  function Command(
    { appearance = 'panel', children, className, density = 'default', keyboardHelp, label, resultCount, resultCountLabel, ...props },
    ref
  ) {
    const announcement =
      resultCount === undefined || !resultCountLabel ? undefined : resultCountLabel(resultCount)

    return (
      <CommandPrimitive
        {...props}
        ref={ref}
        label={label}
        data-appearance={appearance === 'bare' ? 'bare' : undefined}
        data-row-density={density === 'compact' ? 'compact' : undefined}
        className={cn(styles.root, className)}
      >
        {children}
        {keyboardHelp ? <div className={styles.keyboardHelp}>{keyboardHelp}</div> : null}
        {announcement ? (
          <div className={styles.liveRegion} aria-live="polite" aria-atomic="true">
            {announcement}
          </div>
        ) : null}
      </CommandPrimitive>
    )
  }
)

export interface CommandDialogProps
  extends Omit<CommandProps, 'className' | 'title'>, Pick<BasePrimitiveProps, 'className'> {
  /**
   * Collapses the dialog frame so the command panel is the only surface on screen.
   *
   * By default a command dialog draws two boxes: the dialog frame, with its titled header, and the
   * command root's own bordered panel inside it. A palette wants only the second — the search
   * field, the scopes and the rows *are* the surface, and a header would name in prose what the
   * panel already shows. With `bare` the dialog wrapper gives up its border, background, shadow and
   * padding, and its header is rendered for assistive technology only, so one panel remains. The
   * close control stays visible, over the panel's own corner.
   *
   * Defaults to `false`: every existing command dialog renders exactly as it did.
   */
  bare?: boolean
  closeLabel: string
  description?: React.ReactNode
  onOpenChange: (open: boolean) => void
  open: boolean
  shortcut?: CommandShortcutBinding
  title: React.ReactNode
}

export function CommandDialog({
  bare = false,
  children,
  className,
  closeLabel,
  description,
  onOpenChange,
  open,
  shortcut = COMMAND_SHORTCUT,
  title,
  ...props
}: CommandDialogProps) {
  useCommandShortcut(() => onOpenChange(true), shortcut)

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        title={title}
        description={description}
        closeLabel={closeLabel}
        visuallyHiddenHeader={bare}
        className={bare ? styles.dialogBare : styles.dialog}
      >
        <Command {...props} className={className}>
          {children}
        </Command>
      </DialogContent>
    </Dialog>
  )
}

export function useCommandShortcut(
  onOpen: () => void,
  shortcut: CommandShortcutBinding = COMMAND_SHORTCUT
): void {
  const onOpenRef = React.useRef(onOpen)
  onOpenRef.current = onOpen

  React.useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      if (
        event.altKey !== shortcut.altKey ||
        event.shiftKey !== shortcut.shiftKey ||
        event.ctrlKey ||
        event.metaKey ||
        event.code !== shortcut.code
      ) {
        return
      }

      event.preventDefault()
      onOpenRef.current()
    }

    document.addEventListener('keydown', handleKeyDown)
    return () => document.removeEventListener('keydown', handleKeyDown)
  }, [shortcut])
}

export const CommandInput = React.forwardRef<
  React.ElementRef<typeof CommandPrimitive.Input>,
  React.ComponentPropsWithoutRef<typeof CommandPrimitive.Input>
>(({ className, ...props }, ref) => (
  <div className={styles.inputWrapper}>
    <SaraIcon name="action.search" size="sm" decorative />
    <CommandPrimitive.Input {...props} ref={ref} className={cn(styles.input, className)} />
  </div>
))
CommandInput.displayName = 'CommandInput'

export const CommandList = React.forwardRef<
  React.ElementRef<typeof CommandPrimitive.List>,
  React.ComponentPropsWithoutRef<typeof CommandPrimitive.List>
>(({ className, ...props }, ref) => (
  <CommandPrimitive.List {...props} ref={ref} className={cn(styles.list, className)} />
))
CommandList.displayName = 'CommandList'

export const CommandEmpty = React.forwardRef<
  React.ElementRef<typeof CommandPrimitive.Empty>,
  React.ComponentPropsWithoutRef<typeof CommandPrimitive.Empty>
>(({ className, ...props }, ref) => (
  <CommandPrimitive.Empty {...props} ref={ref} className={cn(styles.empty, className)} />
))
CommandEmpty.displayName = 'CommandEmpty'

export const CommandGroup = React.forwardRef<
  React.ElementRef<typeof CommandPrimitive.Group>,
  React.ComponentPropsWithoutRef<typeof CommandPrimitive.Group>
>(({ className, ...props }, ref) => (
  <CommandPrimitive.Group {...props} ref={ref} className={cn(styles.group, className)} />
))
CommandGroup.displayName = 'CommandGroup'

export const CommandItem = React.forwardRef<
  React.ElementRef<typeof CommandPrimitive.Item>,
  React.ComponentPropsWithoutRef<typeof CommandPrimitive.Item>
>(({ className, ...props }, ref) => (
  <CommandPrimitive.Item {...props} ref={ref} className={cn(styles.item, className)} />
))
CommandItem.displayName = 'CommandItem'

export const CommandSeparator = React.forwardRef<
  React.ElementRef<typeof CommandPrimitive.Separator>,
  React.ComponentPropsWithoutRef<typeof CommandPrimitive.Separator>
>(({ className, ...props }, ref) => (
  <CommandPrimitive.Separator {...props} ref={ref} className={cn(styles.separator, className)} />
))
CommandSeparator.displayName = 'CommandSeparator'

export const CommandShortcut = React.forwardRef<
  HTMLSpanElement,
  React.HTMLAttributes<HTMLSpanElement> & BasePrimitiveProps
>(({ className, ...props }, ref) => (
  <span {...props} ref={ref} className={cn(styles.shortcut, className)} />
))
CommandShortcut.displayName = 'CommandShortcut'
