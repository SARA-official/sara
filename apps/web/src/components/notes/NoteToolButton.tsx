import { Button, type IconName } from '@/design-system'

type NoteToolButtonProps = {
  icon: IconName
  label: string
  /** Leave it out for a command that has no on and off. */
  active?: boolean
  disabled?: boolean
  /** `md` is the 44 px button of the phone bar. */
  size?: 'xs' | 'md'
  onClick: () => void
}

/** One formatting tool: frameless at rest, the pressed look of the neutral toggle while it applies. */
export function NoteToolButton({
  icon,
  label,
  active,
  disabled,
  size = 'xs',
  onClick,
}: NoteToolButtonProps) {
  return (
    <Button
      variant={active ? 'neutral' : 'ghost'}
      size={size}
      iconOnly
      icon={icon}
      onClick={onClick}
      disabled={disabled}
      disabledLook="dimmed"
      title={label}
      aria-label={label}
      aria-pressed={active}
    />
  )
}
