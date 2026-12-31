export function buildEntityHref(entityType: string, entityId: string): string | null {
  if (entityType === 'contact' || entityType === 'person') return `/contacts/${entityId}`
  if (entityType === 'company') return `/companies/${entityId}`
  if (entityType === 'project') return `/projects/${entityId}`
  if (entityType === 'task') return `/tasks?task=${entityId}`
  if (entityType === 'calendar_event') return `/calendar?eventId=${entityId}`
  if (entityType === 'asset') return `/dam?asset=${entityId}`
  if (entityType === 'email_message') return `/emails?message=${entityId}&timeframe=all`
  if (entityType === 'email_thread') return `/emails?thread=${entityId}&timeframe=all`
  return null
}
