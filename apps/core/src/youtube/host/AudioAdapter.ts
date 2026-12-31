import { createReadStream } from 'node:fs';
import { basename } from 'node:path';
import { assetService } from '../../services/AssetService';
import { transcribeAudioAsset } from '../../services/voice-input/LongAudioTranscriptionService';
import { audioPresentationSettingsService } from '../../services/AudioPresentationSettingsService';
import { runWithDatabaseTenantContext } from '../../services/DatabaseTenantContext';
import type { AudioPort } from '../ingest';
import { downloadAudioFile } from '../audioProcess';
import { assertActive } from '../errors';
export function createAudioAdapter(executable: string): AudioPort {
    return {
        async download(input) {
            const existing = await audioPresentationSettingsService.getMaxAudioUpload(input.scope.tenantId);
            const maxBytes = Math.min(existing.bytes, input.settings.audio_download_max_bytes);
            const local = await downloadAudioFile({ executable, videoId: input.videoId, maxBytes,
                deadlineMs: input.settings.audio_download_deadline_ms, signal: input.signal });
            try {
                assertActive(input.signal);
                const saved = await assetService.createGeneratedAssetFromStream({
                    tenant_id: input.scope.tenantId, owner_id: input.scope.userId, actor_id: input.scope.userId, actor_type: 'user',
                    filename: `${input.videoId}-${basename(local.path)}`, mime: local.mime, stream: createReadStream(local.path),
                    max_bytes: maxBytes, declared_size: local.bytes, title: `YouTube ${input.videoId} – Audio`,
                    description: `Audio-Fallback für https://www.youtube.com/watch?v=${input.videoId}`,
                    source: { source_provider: 'sara', source_object_id: `youtube:audio:${input.scope.userId}:${input.videoId}:${input.scope.traceId}` },
                    audit_source: 'youtube_audio_import',
                });
                return { asset_id: saved.asset_id, asset_version_id: saved.asset_version_id, title: `YouTube ${input.videoId}` };
            }
            finally {
                await local.cleanup();
            }
        },
        async transcribe(input) {
            return runWithDatabaseTenantContext({ tenantId: input.scope.tenantId, userId: input.scope.userId }, () => transcribeAudioAsset({ tenantId: input.scope.tenantId, userId: input.scope.userId, assetId: input.assetId, signal: input.signal }));
        },
    };
}
