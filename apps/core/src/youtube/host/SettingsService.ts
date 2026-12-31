import { tenantSettingsService } from '../../services/TenantSettingsService';
import { DEFAULT_SETTINGS, type Settings } from '../contracts';
import { parseSettings } from '../settings';
export const YOUTUBE_SETTINGS_KEY = 'youtube_intelligence';
export class YouTubeSettingsService {
    async get(tenantId: string): Promise<{
        revision: number;
        effective: Settings;
        defaults: Readonly<Settings>;
    }> {
        const stored = await tenantSettingsService.getSettingRecord<Partial<Settings>>(tenantId, YOUTUBE_SETTINGS_KEY);
        return { revision: stored?.revision ?? 0, effective: parseSettings(stored?.value ?? {}), defaults: DEFAULT_SETTINGS };
    }
    async update(tenantId: string, userId: string, expectedRevision: number, patch: Partial<Settings>) {
        const old = await this.get(tenantId);
        const value = parseSettings({ ...old.effective, ...patch });
        await tenantSettingsService.upsertSetting({ tenantId, key: YOUTUBE_SETTINGS_KEY,
            value: value as unknown as Record<string, unknown>, actorId: userId, actorKind: 'user',
            expectedRevision, reason: 'youtube_intelligence_update' });
        return this.get(tenantId);
    }
}
