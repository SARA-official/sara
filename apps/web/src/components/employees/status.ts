/** Colour of an employee record's state; the badge always names the state as well. */
export function employeeStatusTone(status: string): 'success' | 'neutral' | 'danger' {
  if (status === 'active') return 'success'
  if (status === 'disabled') return 'neutral'
  return 'danger'
}

/** A name of one part shows its first two letters ("Qwen" is QW); longer names keep the avatar's own initials. */
export function employeeInitials(name: string): string | undefined {
  const parts = name.trim().split(/\s+/)
  return parts.length === 1 && parts[0] ? parts[0].slice(0, 2).toLocaleUpperCase() : undefined
}
