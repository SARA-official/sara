/**
 * The one source for the colour of a hat (picked by the user, stored as a Tailwind colour name).
 * The values are in `hat-colors.module.css`; the menu in the page header and every mark on /hats
 * read them from there. An unknown name is drawn as blue.
 */
export const HAT_COLOR_KEYS = [
  'blue',
  'red',
  'green',
  'yellow',
  'purple',
  'pink',
  'gray',
  'orange',
  'cyan',
  'indigo',
] as const
export type HatColorKey = (typeof HAT_COLOR_KEYS)[number]

export function hatColorKey(color: string | null | undefined): HatColorKey {
  return HAT_COLOR_KEYS.find((key) => key === color) ?? 'blue'
}
