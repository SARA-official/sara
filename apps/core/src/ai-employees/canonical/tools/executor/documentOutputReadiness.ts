import { throwIfExecutorRuntimeStopped, type CanonicalAgentExecutorContext } from './shared'

/** Publication barrier, not a prose classifier: a queued document export is not a PDF yet. */
export async function waitForChatDocumentPdfs(
  ctx: Pick<CanonicalAgentExecutorContext, 'input' | 'db'>
): Promise<void> {
  const { input, db } = ctx
  const runtime = input.runtime
  if (!runtime?.chatTurnId || !input.userId) return
  let announced = false
  for (;;) {
    await throwIfExecutorRuntimeStopped(input)
    // All authority comes from this execution, never model-supplied artifact/routing IDs.
    // No transaction is held while the existing render worker seals these exact revisions.
    const outputs = await db.selectFrom('artifact_revision as revision')
      .innerJoin('artifact_instance as artifact', join => join
        .onRef('artifact.id', '=', 'revision.artifact_id')
        .onRef('artifact.tenant_id', '=', 'revision.tenant_id'))
      .innerJoin('artifact_output as output', join => join
        .onRef('output.revision_id', '=', 'revision.id')
        .onRef('output.tenant_id', '=', 'revision.tenant_id'))
      .select(['output.state', 'output.asset_version_id'])
      .where('revision.tenant_id', '=', input.tenantId)
      .where('revision.causative_session_id', '=', runtime.sessionId)
      .where('revision.causative_run_id', '=', runtime.runId)
      .where('artifact.owner_user_id', '=', input.userId)
      .where('artifact.artifact_type', '=', 'document')
      .where('output.format', '=', 'pdf')
      .where('output.role', '=', 'primary')
      .execute()
    await throwIfExecutorRuntimeStopped(input)
    if (outputs.some(output => output.state === 'failed' || output.state === 'retired')) {
      throw new Error('CHAT_DOCUMENT_PDF_NOT_READY: PDF export failed or was retired; reply was not published.')
    }
    if (outputs.every(output => output.state === 'ready' && output.asset_version_id)) return
    if (!announced) {
      await input.progress?.({ progressKey: 'artifact.render', label: 'PDF wird erstellt.' })
      announced = true
    }
    // The existing run deadline/cancellation owns the wait budget; expiry never grants publication.
    await new Promise<void>(resolve => setTimeout(resolve, 1_000))
  }
}
