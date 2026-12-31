/** Bell delivery must never turn an accepted/queued mail into an HTTP send failure or retry. */
export async function syncOutboundSendNotification(input: { tenantId: string; userId: string; sendId: string }): Promise<void> {
  try {
    const { notificationService } = await import('../../NotificationService')
    await notificationService.syncOutboundSend(input)
  } catch {
    console.warn(JSON.stringify({ event: 'outbound.notification_sync_failed',
      tenant_id: input.tenantId, user_id: input.userId, send_id: input.sendId }))
  }
}
