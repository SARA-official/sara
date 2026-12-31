import { assetService } from '../../services/AssetService';
import type { AssetPort } from '../contracts';
/** Tenant/owner are trusted scope, never accepted as caption/model fields. */
export const sourceAssets: AssetPort = {
    async save(input) {
        return assetService.createGeneratedAssetFromBuffer({
            tenant_id: input.scope.tenantId, owner_id: input.scope.userId,
            actor_id: input.scope.userId, actor_type: 'user',
            filename: input.filename, mime: input.mime, bytes: Buffer.from(input.bytes),
            title: input.title, description: input.description, read_only: true, no_ai_usage: false,
            source: { source_provider: 'sara', source_object_id: input.sourceKey },
            audit_source: 'youtube_transcript_import',
        });
    },
};
