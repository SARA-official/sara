/** Non-terminal render hint. Revision reads remain authoritative for bytes and receipt state. */
export interface ArtifactPreviewReadyEvent {
  thread_id: string
  session_id: string
  run_id: string
  tenant_id?: string
  revision_ref: string
  operation_ref: string
  artifact_ref: string
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

export function parseArtifactPreviewReady(value: unknown, threadId: string): ArtifactPreviewReadyEvent | null {
  if (!value || typeof value !== 'object') return null
  const event = value as Record<string, unknown>
  if (event.thread_id !== threadId || typeof event.detail !== 'string' ||
      typeof event.session_id !== 'string' || !UUID.test(event.session_id) ||
      typeof event.run_id !== 'string' || !UUID.test(event.run_id) ||
      (event.tenant_id !== undefined && typeof event.tenant_id !== 'string')) return null
  try {
    const detail: unknown = JSON.parse(event.detail)
    if (!detail || typeof detail !== 'object') return null
    const payload = detail as Record<string, unknown>
    if (payload.schema !== 'sara.artifact-preview-ready.v1' ||
        payload.output_role !== 'slide-page-001' || payload.output_state !== 'ready' ||
        typeof payload.revision_ref !== 'string' || !UUID.test(payload.revision_ref) ||
        typeof payload.operation_ref !== 'string' || !UUID.test(payload.operation_ref) ||
        typeof payload.artifact_ref !== 'string' || !payload.artifact_ref.trim()) return null
    return {
      thread_id: threadId, session_id: event.session_id, run_id: event.run_id,
      ...(typeof event.tenant_id === 'string' ? { tenant_id: event.tenant_id } : {}),
      revision_ref: payload.revision_ref, operation_ref: payload.operation_ref,
      artifact_ref: payload.artifact_ref,
    }
  } catch {
    return null
  }
}
