import { randomUUID } from 'node:crypto';
import type { Ingress, Settings } from './contracts';
import { interactive, randomMilliseconds } from './settings';
import { YouTubeError } from './errors';
export interface GateState {
    schema: 'sara.youtube.serializer.v1';
    generation: string;
    lease: {
        token: string;
        requestId: string;
        expiresAt: number;
    } | null;
    waiting: Record<string, {
        priority: number;
        arrival: number;
        touchedAt: number;
    }>;
    interactiveAt: number;
    backgroundAt: number;
    cooldownUntil: number;
    quarantine: boolean;
    lastFinishedAt: number | null;
}
export type GateResult = {
    kind: 'lease';
    token: string;
} | {
    kind: 'wait';
    resumeAt: number;
    reason: 'active' | 'priority' | 'jitter' | 'cooldown';
};
/** The store serializes this pure transition through optimistic CAS (Redis WATCH/MULTI). */
export interface AtomicGateStore {
    change<T>(fn: (state: GateState) => {
        state: GateState;
        result: T;
    }): Promise<T>;
}
export function initialGate(generation: string = randomUUID()): GateState {
    return { schema: 'sara.youtube.serializer.v1', generation, lease: null, waiting: {}, interactiveAt: 0, backgroundAt: 0, cooldownUntil: 0, quarantine: false, lastFinishedAt: null };
}
export function validateGate(value: unknown): GateState {
    const s = value as GateState;
    if (!s || s.schema !== 'sara.youtube.serializer.v1' || typeof s.generation !== 'string' ||
        typeof s.quarantine !== 'boolean' || !s.waiting || typeof s.waiting !== 'object' ||
        ![s.interactiveAt, s.backgroundAt, s.cooldownUntil].every(Number.isFinite) ||
        (s.lease !== null && (!s.lease || !Number.isFinite(s.lease.expiresAt) || !s.lease.token || !s.lease.requestId))) {
        throw new YouTubeError('EGRESS_UNAVAILABLE');
    }
    for (const member of Object.values(s.waiting))
        if (!member || ![member.priority, member.arrival, member.touchedAt].every(Number.isFinite))
            throw new YouTubeError('EGRESS_UNAVAILABLE');
    return s;
}
export class EgressSerializer {
    constructor(private readonly store: AtomicGateStore, private readonly now = Date.now, private readonly random = Math.random) { }
    reserve(requestId: string, ingress: Ingress, leaseMs: number): Promise<GateResult> {
        if (!/^[A-Za-z0-9._:-]{1,256}$/.test(requestId) || leaseMs < 1000)
            throw new YouTubeError('INVALID_INPUT');
        const now = this.now();
        return this.store.change(state => {
            if (state.quarantine || (state.lease && state.lease.expiresAt <= now)) {
                // An expired client lease is NOT proof that its socket/process has stopped.
                // Refuse re-granting rather than silently permit two live acquisitions.
                state.quarantine = true;
                return { state, result: { kind: 'wait', resumeAt: now + 60000, reason: 'active' } as GateResult };
            }
            // Pending entries are not network owners. Stale request cleanup cannot release a lease.
            for (const [id, item] of Object.entries(state.waiting))
                if (now - item.touchedAt > 30 * 60000)
                    delete state.waiting[id];
            const priority = interactive(ingress) ? 0 : ingress === 'task' ? 1 : 2;
            const old = state.waiting[requestId];
            state.waiting[requestId] = { priority, arrival: old?.arrival ?? now, touchedAt: now };
            if (state.cooldownUntil > now)
                return { state, result: { kind: 'wait', resumeAt: state.cooldownUntil, reason: 'cooldown' } as GateResult };
            if (state.lease)
                return { state, result: { kind: 'wait', resumeAt: now + 5000, reason: 'active' } as GateResult };
            const first = Object.entries(state.waiting).sort((a, b) => a[1].priority - b[1].priority || a[1].arrival - b[1].arrival || a[0].localeCompare(b[0]))[0]!;
            if (first[0] !== requestId)
                return { state, result: { kind: 'wait', resumeAt: now + 5000, reason: 'priority' } as GateResult };
            const due = interactive(ingress) ? state.interactiveAt : state.backgroundAt;
            if (due > now)
                return { state, result: { kind: 'wait', resumeAt: due, reason: 'jitter' } as GateResult };
            const token = randomUUID();
            state.lease = { token, requestId, expiresAt: now + leaseMs };
            delete state.waiting[requestId];
            return { state, result: { kind: 'lease', token } as GateResult };
        });
    }
    async renew(token: string, leaseMs: number): Promise<void> {
        const now = this.now();
        const ok = await this.store.change(state => {
            if (state.quarantine || !state.lease || state.lease.token !== token || state.lease.expiresAt <= now)
                return { state, result: false };
            state.lease.expiresAt = now + leaseMs;
            return { state, result: true };
        });
        if (!ok)
            throw new YouTubeError('EGRESS_LEASE_LOST');
    }
    async finish(token: string, settings: Settings, cooldownMs = 0): Promise<void> {
        const now = this.now();
        // Sample once per completed acquisition. Queue polls do NOT re-roll these intervals.
        const chatAt = now + randomMilliseconds(settings.chat_delay_seconds, this.random);
        const backgroundAt = now + randomMilliseconds(settings.background_delay_seconds, this.random);
        const ok = await this.store.change(state => {
            if (!state.lease || state.lease.token !== token || state.quarantine)
                return { state, result: false };
            state.lease = null;
            state.lastFinishedAt = now;
            state.interactiveAt = chatAt;
            state.backgroundAt = backgroundAt;
            state.cooldownUntil = Math.max(state.cooldownUntil, now + cooldownMs);
            return { state, result: true };
        });
        if (!ok)
            throw new YouTubeError('EGRESS_LEASE_LOST');
    }
    async cancelPending(requestId: string): Promise<void> {
        await this.store.change(state => { delete state.waiting[requestId]; return { state, result: undefined }; });
    }
    async snapshot(): Promise<GateState> { return this.store.change(state => ({ state, result: structuredClone(state) })); }
    /** Admin-only recovery: caller must first establish that the former network owner is stopped. */
    async recover(expectedGeneration: string, confirmedFormerWorkerStopped: boolean, cooldownMs: number): Promise<void> {
        if (!confirmedFormerWorkerStopped)
            throw new YouTubeError('INVALID_INPUT');
        const now = this.now();
        const ok = await this.store.change(state => {
            if (state.generation !== expectedGeneration || (state.lease && state.lease.expiresAt > now))
                return { state, result: false };
            const next = initialGate();
            next.cooldownUntil = now + Math.max(0, cooldownMs);
            return { state: next, result: true };
        });
        if (!ok)
            throw new YouTubeError('EGRESS_BUSY');
    }
}
export async function withLease<T>(input: {
    serializer: EgressSerializer;
    token: string;
    settings: Settings;
    signal: AbortSignal;
    run: (signal: AbortSignal) => Promise<T>;
}): Promise<T> {
    const controller = new AbortController();
    const signal = AbortSignal.any([input.signal, controller.signal]);
    const leaseMs = Math.max(input.settings.audio_download_deadline_ms, input.settings.acquisition_deadline_ms) + 60000;
    let renewal: Promise<void> | null = null;
    let leaseLost = false;
    const timer = setInterval(() => {
        if (renewal)
            return;
        renewal = input.serializer.renew(input.token, leaseMs).catch(() => {
            leaseLost = true;
            controller.abort(new YouTubeError('EGRESS_LEASE_LOST'));
        }).finally(() => { renewal = null; });
    }, 5000);
    timer.unref?.();
    let cooldown = 0;
    try {
        const result = await input.run(signal);
        if (leaseLost)
            throw new YouTubeError('EGRESS_LEASE_LOST');
        return result;
    }
    catch (error) {
        if (error instanceof YouTubeError && (error.code === 'RATE_LIMITED' || error.code === 'SOURCE_BLOCKED')) {
            // Never shorten a provider's Retry-After to a local maximum.
            cooldown = Math.max(input.settings.circuit_cooldown_ms, error.retryAfterMs ?? 0);
        }
        throw error;
    }
    finally {
        clearInterval(timer);
        if (renewal)
            await renewal;
        // run() must settle/cancel all HTTP bodies and child processes before this boundary.
        await input.serializer.finish(input.token, input.settings, cooldown);
    }
}
