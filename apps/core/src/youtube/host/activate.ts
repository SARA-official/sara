/** Explicit platform-only canary decision; never run by installer or user/agent tools. */
import { randomUUID } from 'node:crypto';
import { CAPABILITY, VERSION } from '../contracts';
async function main() {
    const args = process.argv.slice(2), option = (key: string) => { const i = args.indexOf(key); return i < 0 ? undefined : args[i + 1]; };
    const tenantId = option('--tenant-id'), userId = option('--decided-by'), toStage = args.includes('--disable') ? 'disabled' : 'canary';
    if (!tenantId || !userId || ![tenantId, userId].every(s => /^[0-9a-f-]{36}$/i.test(s)))
        throw new Error('Require --tenant-id UUID and --decided-by UUID.');
    const idempotencyKey = option('--decision-key') ?? `youtube:${randomUUID()}`;
    if (!args.includes('--apply')) {
        console.log(JSON.stringify({ dry_run: true, tenantId, userId, capabilityId: CAPABILITY, toStage, idempotencyKey }));
        return;
    }
    const [{ getDatabase, closeDatabase }, { TenantAccessService }, { ToolBrokerRolloutService }, { runWithDatabaseTenantContext }] = await Promise.all([
        import('../../config/database'), import('../../services/TenantAccessService'), import('../../toolbroker/rollout/ToolBrokerRolloutService'), import('../../services/DatabaseTenantContext')
    ]);
    try {
        if (!await new TenantAccessService().isPlatformAdmin(userId))
            throw new Error('The named decision actor is not a platform administrator.');
        const result = await runWithDatabaseTenantContext({ tenantId, userId, tenantRole: 'admin', isPlatformAdmin: true }, () => new ToolBrokerRolloutService(getDatabase()).requestDecision({ tenantId, capabilityId: CAPABILITY, capabilityVersion: VERSION,
            decidedBy: userId, idempotencyKey, toStage, operatorActivationOptIn: toStage === 'canary',
            reason: 'Explicit YouTube canary decision after local tests and host preflight; no automatic promotion to default.' }));
        console.log(JSON.stringify(result, null, 2));
        if (result.decision.decision !== 'applied')
            process.exitCode = 1;
    }
    finally {
        await closeDatabase();
    }
}
main().catch(error => { console.error(error instanceof Error ? error.message : 'Activation failed.'); process.exitCode = 1; });
