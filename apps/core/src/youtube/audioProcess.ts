import { spawn } from 'node:child_process';
import { mkdtemp, readdir, stat, rm } from 'node:fs/promises';
import { join, isAbsolute } from 'node:path';
import { tmpdir } from 'node:os';
import { YouTubeError, assertActive } from './errors';
import { canonicalVideoUrl, videoId } from './url';
export interface LocalAudio {
    path: string;
    mime: string;
    bytes: number;
    cleanup(): Promise<void>;
}
/** Fixed argument vector. Never accepts shell fragments, arbitrary URLs, configs, cookies or commands. */
export function audioArguments(id: string, directory: string, maxBytes: number): string[] {
    return ['--ignore-config', '--no-plugin-dirs', '--no-cache-dir', '--no-playlist', '--no-progress',
        '--no-warnings', '--no-part', '--no-continue', '--no-remote-components',
        '--retries', '0', '--fragment-retries', '0', '--extractor-retries', '0', '--file-access-retries', '0',
        '--concurrent-fragments', '1', '--socket-timeout', '20', '--max-filesize', String(maxBytes),
        '--format', 'bestaudio[ext=m4a]/bestaudio[ext=webm]',
        '--output', join(directory, 'audio.%(ext)s'), '--', canonicalVideoUrl(videoId(id))];
}
export async function downloadAudioFile(input: {
    executable: string;
    videoId: string;
    maxBytes: number;
    deadlineMs: number;
    signal: AbortSignal;
}): Promise<LocalAudio> {
    if (!isAbsolute(input.executable) || !Number.isSafeInteger(input.maxBytes) || input.maxBytes < 1)
        throw new YouTubeError('AUDIO_DOWNLOADER_MISSING');
    assertActive(input.signal);
    const directory = await mkdtemp(join(tmpdir(), 'sara-youtube-'));
    let child: ReturnType<typeof spawn> | null = null;
    let killed = false;
    let killTimer: ReturnType<typeof setTimeout> | undefined;
    let failure: YouTubeError | null = null;
    let stderr = '';
    let checking = false;
    const stop = () => {
        if (!child?.pid || killed)
            return;
        killed = true;
        const signalGroup = (sig: NodeJS.Signals) => { try {
            if (process.platform === 'win32')
                child!.kill(sig);
            else
                process.kill(-child!.pid!, sig);
        }
        catch { /* group already exited */ } };
        signalGroup('SIGTERM');
        killTimer = setTimeout(() => signalGroup('SIGKILL'), 1000);
        killTimer.unref();
    };
    const abort = () => { failure = new YouTubeError('CANCELLED'); stop(); };
    const deadline = setTimeout(() => { failure = new YouTubeError('NETWORK_TIMEOUT'); stop(); }, input.deadlineMs);
    const monitor = setInterval(() => {
        if (checking)
            return;
        checking = true;
        void readdir(directory).then(async (names) => {
            let total = 0;
            for (const name of names) {
                try {
                    total += (await stat(join(directory, name))).size;
                }
                catch { }
            }
            if (total > input.maxBytes) {
                failure = new YouTubeError('BODY_LIMIT_EXCEEDED');
                stop();
            }
        }).catch(() => { }).finally(() => { checking = false; });
    }, 250);
    try {
        child = spawn(input.executable, audioArguments(input.videoId, directory, input.maxBytes), {
            shell: false, detached: process.platform !== 'win32', cwd: directory,
            env: { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: directory, LANG: 'C.UTF-8',
                TMPDIR: directory, PYTHONNOUSERSITE: '1', PYTHONDONTWRITEBYTECODE: '1' },
            stdio: ['ignore', 'ignore', 'pipe'],
        });
        child.stderr?.on('data', (chunk: Buffer) => { stderr = (stderr + chunk.toString('utf8')).slice(-65536); });
        input.signal.addEventListener('abort', abort, { once: true });
        if (input.signal.aborted)
            abort();
        await new Promise<void>((resolve, reject) => {
            child!.once('error', () => reject(new YouTubeError('AUDIO_DOWNLOADER_MISSING')));
            child!.once('close', (code) => {
                if (failure) {
                    if (child?.pid && process.platform !== 'win32') {
                        try {
                            process.kill(-child.pid, 'SIGKILL');
                        }
                        catch { }
                    }
                    return reject(failure);
                }
                if (code !== 0) {
                    if (/429|too many requests/i.test(stderr))
                        return reject(new YouTubeError('RATE_LIMITED'));
                    if (/not a bot|captcha|403|IP.?blocked/i.test(stderr))
                        return reject(new YouTubeError('SOURCE_BLOCKED'));
                    if (/sign.in|private video|members.only|age.restrict/i.test(stderr))
                        return reject(new YouTubeError('ACCESS_REQUIRED'));
                    return reject(new YouTubeError('AUDIO_DOWNLOAD_FAILED'));
                }
                resolve();
            });
        });
        assertActive(input.signal);
        const names = (await readdir(directory)).filter(n => /^audio\.(m4a|webm)$/.test(n));
        if (names.length !== 1)
            throw new YouTubeError('AUDIO_DOWNLOAD_FAILED');
        const path = join(directory, names[0]!);
        const info = await stat(path);
        if (!info.isFile() || info.size <= 0 || info.size > input.maxBytes)
            throw new YouTubeError('BODY_LIMIT_EXCEEDED');
        return { path, bytes: info.size, mime: names[0]!.endsWith('.m4a') ? 'audio/mp4' : 'audio/webm', cleanup: () => rm(directory, { recursive: true, force: true }) };
    }
    catch (error) {
        await rm(directory, { recursive: true, force: true });
        throw error;
    }
    finally {
        clearTimeout(deadline);
        clearInterval(monitor);
        if (killTimer)
            clearTimeout(killTimer);
        input.signal.removeEventListener('abort', abort);
        stderr = '';
    }
}
