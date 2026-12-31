import { describe, expect, it, vi } from 'vitest';
import { CaptionExtractor } from './captions';
import { DEFAULT_SETTINGS } from './contracts';
import { safeError, YouTubeError } from './errors';

const player = {
    playabilityStatus: { status: 'OK' },
    videoDetails: { videoId: 'WrCjAAl9okA' },
    captions: { playerCaptionsTracklistRenderer: { captionTracks: [{
        baseUrl: 'https://www.youtube.com/api/timedtext?v=WrCjAAl9okA&lang=en', languageCode: 'en',
    }] } },
};

describe('safe acquisition failure classification', () => {
    it.each([
        ['player_http', 1, 'bot_check'], ['timedtext_http', 2, 'bot_check'],
        ['player_playability', 1, 'bot_check'], ['player_playability', 1, 'captcha'],
        ['player_playability', 1, 'unusual_traffic'],
    ] as const)('preserves %s through the persisted safe error boundary', async (stage, requestCount, blockReason) => {
        const http = vi.fn(async (url: string, init: RequestInit) => {
            if (new URL(url).pathname === '/api/timedtext')
                return new Response('private upstream response', { status: 403 });
            expect(url).toBe('https://www.youtube.com/youtubei/v1/player?prettyPrint=false');
            expect(init.method).toBe('POST');
            expect(init.headers).toEqual({
                'content-type': 'application/json', 'x-youtube-client-name': '3',
                'x-youtube-client-version': '21.26.364',
                'user-agent': 'com.google.android.youtube/21.26.364 (Linux; U; Android 11) gzip',
                origin: 'https://www.youtube.com',
            });
            expect(JSON.parse(String(init.body))).toEqual({ videoId: 'WrCjAAl9okA', context: { client: {
                clientName: 'ANDROID', clientVersion: '21.26.364', androidSdkVersion: 30,
                userAgent: 'com.google.android.youtube/21.26.364 (Linux; U; Android 11) gzip',
                osName: 'Android', osVersion: '11',
            } } });
            if (stage === 'player_http')
                return new Response('private upstream response', { status: 403 });
            return Response.json(stage === 'player_playability'
                ? { playabilityStatus: { status: 'LOGIN_REQUIRED', reason: `${blockReason === 'captcha' ? 'Captcha' : blockReason === 'unusual_traffic' ? 'Unusual traffic' : 'Bot'} challenge; private upstream details` } }
                : player);
        });
        const extractor = new CaptionExtractor(http);
        const error = await extractor.acquire({ id: 'WrCjAAl9okA', settings: DEFAULT_SETTINGS,
            signal: new AbortController().signal }).catch(value => value);
        expect(error).toBeInstanceOf(YouTubeError);
        expect(safeError(error)).toEqual({ code: 'SOURCE_BLOCKED', message: new YouTubeError('SOURCE_BLOCKED').message,
            acquisition_stage: stage, ...(stage === 'player_playability' ? { player_status: 'LOGIN_REQUIRED', block_reason: blockReason } : { http_status: 403 }) });
        expect(http).toHaveBeenCalledTimes(requestCount);
    });

    it.each([
        ['SOURCE_BLOCKED', { acquisition_stage: 'player_http', http_status: 403 }, { acquisition_stage: 'player_http', http_status: 403 }],
        ['SOURCE_BLOCKED', { acquisition_stage: 'timedtext_http', http_status: 403 }, { acquisition_stage: 'timedtext_http', http_status: 403 }],
        ['SOURCE_BLOCKED', { acquisition_stage: 'player_playability', http_status: 403 }, { acquisition_stage: 'player_playability' }],
        ['SOURCE_BLOCKED', { acquisition_stage: 'player_playability', player_status: 'UNPLAYABLE', block_reason: 'captcha' }, { acquisition_stage: 'player_playability', player_status: 'UNPLAYABLE', block_reason: 'captcha' }],
        ['SOURCE_BLOCKED', { acquisition_stage: 'player_playability', player_status: 'https://private.invalid/?token=private', block_reason: 'private-secret' }, { acquisition_stage: 'player_playability' }],
        ['SOURCE_BLOCKED', { acquisition_stage: 'player_http', http_status: 403, player_status: 'LOGIN_REQUIRED', block_reason: 'bot_check' }, { acquisition_stage: 'player_http', http_status: 403 }],
        ['SOURCE_BLOCKED', { acquisition_stage: 'https://private.invalid/token', http_status: 403 }, {}],
        ['SOURCE_BLOCKED', { acquisition_stage: 'player_http', http_status: 500 }, {}],
        ['SOURCE_BLOCKED', { acquisition_stage: 'timedtext_http' }, {}],
        ['NETWORK_FAILED', { acquisition_stage: 'player_http', http_status: 403 }, {}],
    ] as const)('contains arbitrary provider fields for %s / %j', (code, details, diagnostic) => {
        const error = new YouTubeError(code, { ...details, reason: 'private response reason',
            body: 'private provider body', url: 'https://private.invalid/?token=private', cookie: 'private-cookie', token: 'private-token' });
        expect(safeError(error)).toEqual({ code, message: error.message, ...diagnostic });
    });
});
