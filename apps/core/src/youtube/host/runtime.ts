import type { Kysely } from 'kysely';
import Redis from 'ioredis';
import { getDatabase } from '../../config/database';
import { CaptionExtractor, type FetchPort } from '../captions';
import { EgressSerializer, type AtomicGateStore } from '../serializer';
import { YouTubeIngestService } from '../ingest';
import { CursorCodec } from '../paging';
import { YouTubeError } from '../errors';
import { YouTubeRepository } from './Repository';
import { RedisGateStore } from './RedisGateStore';
import { parseCaptionXml } from './XmlParser';
import { YouTubeSettingsService } from './SettingsService';
import { sourceAssets } from './SourceAssets';
import { youtubeModel } from './ModelAdapter';
import { createAudioAdapter } from './AudioAdapter';
import { YouTubeWorkflow } from './Workflow';
import { providerFetch } from '../../services/providerEgress';
let redis: Redis | undefined;
function rootRedis(): Redis {
    const url = process.env.SARA_YOUTUBE_REDIS_URL ?? process.env.REDIS_URL;
    if (!url)
        throw new YouTubeError('EGRESS_UNAVAILABLE');
    redis ??= new Redis(url, { lazyConnect: true, enableOfflineQueue: false, maxRetriesPerRequest: 1 });
    return redis;
}
export function youtubeGateStore(): RedisGateStore {
    return new RedisGateStore(rootRedis(), process.env.SARA_YOUTUBE_EGRESS_KEY ?? 'sara:youtube:physical-egress:v1');
}
const lazyStore: AtomicGateStore = { change: fn => youtubeGateStore().change(fn) };
export function youtubeCursorCodec(): CursorCodec {
    const secret = process.env.SARA_YOUTUBE_CURSOR_SECRET ?? process.env.SUPABASE_JWT_SECRET;
    if (!secret)
        throw new YouTubeError('EGRESS_UNAVAILABLE');
    return new CursorCodec(secret);
}
function createRuntime(db: Kysely<any>) {
    const repository = new YouTubeRepository(db);
    const settings = new YouTubeSettingsService();
    const serializer = new EgressSerializer(lazyStore);
    const captionFetch: FetchPort = (input, init) => {
        const path = new URL(input).pathname;
        return providerFetch(input, init, {
            serverPurpose: 'youtube_public_caption',
            // These outer ceilings match parseSettings' supported maxima. CaptionExtractor
            // still enforces each tenant's selected timeout and byte limits.
            timeoutMs: 120_000,
            maxBytes: path === '/api/timedtext' ? 128 * 1024 * 1024 : 32 * 1024 * 1024,
        });
    };
    const extractor = new CaptionExtractor(captionFetch, parseCaptionXml);
    const audio = createAudioAdapter(process.env.SARA_YOUTUBE_YTDLP_PATH ?? '');
    const ingest = new YouTubeIngestService(extractor, serializer, repository, sourceAssets, audio);
    return { repository, settings, serializer, ingest,
        workflow: new YouTubeWorkflow(repository, ingest, settings, youtubeModel) };
}
const instances = new WeakMap<object, ReturnType<typeof createRuntime>>();
export function getYouTubeRuntime(db: Kysely<any> = getDatabase() as Kysely<any>) {
    let runtime = instances.get(db);
    if (!runtime) {
        runtime = createRuntime(db);
        instances.set(db, runtime);
    }
    return runtime;
}
/** Explicit process shutdown hook. Never flush or delete shared serializer state. */
export async function closeYouTubeRuntime(): Promise<void> { redis?.disconnect(); redis = undefined; }
