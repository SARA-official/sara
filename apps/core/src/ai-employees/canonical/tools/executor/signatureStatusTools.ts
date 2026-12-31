import { resolveAssetAccess } from './sourceDetailTools'
import { SignatureStatusVerificationService } from '../../../../services/evidence/SignatureStatusVerificationService'
import { resultPayloadString, type CanonicalAgentExecutorContext } from './shared'

export async function executeCanonicalAgentSignatureStatusTool(
  ctx: CanonicalAgentExecutorContext
): Promise<string | null> {
  if (ctx.input.toolName !== 'signature_status_verification') return null

  const payload = ctx.parsed.data as { visual_page_refs: string[] }
  const result = await new SignatureStatusVerificationService(ctx.db as any).verify({
    tenantId: ctx.input.tenantId,
    visualPageRefs: payload.visual_page_refs,
    ...(ctx.input.userId ? { mailboxAccess: await resolveAssetAccess(ctx) } : {}),
  })
  return resultPayloadString(result)
}
