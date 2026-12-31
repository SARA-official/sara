import Redis from 'ioredis';
import { initialGate, validateGate, type AtomicGateStore, type GateState } from '../serializer';
import { YouTubeError } from '../errors';
/** A single root-configured key across ALL core/worker processes sharing one physical egress. */
export class RedisGateStore implements AtomicGateStore {
    constructor(private readonly root: Redis, readonly key = 'sara:youtube:physical-egress:v1') { }
    async change<T>(fn: (state: GateState) => {
        state: GateState;
        result: T;
    }): Promise<T> {
        // WATCH state is connection-local. A dedicated connection prevents concurrent calls from
        // invalidating each other's watches or accidentally committing an unwatched transaction.
        const client = this.root.duplicate({ lazyConnect: true, maxRetriesPerRequest: 1, enableOfflineQueue: false });
        try {
            await client.connect();
            for (let attempt = 0; attempt < 128; attempt++) {
                await client.watch(this.key);
                const raw = await client.get(this.key);
                // A missing key after Redis loss is NOT an empty/free gate. No automatic reinitialization.
                if (raw === null)
                    throw new YouTubeError('EGRESS_UNAVAILABLE');
                let value: GateState;
                try {
                    value = validateGate(JSON.parse(raw));
                }
                catch {
                    throw new YouTubeError('EGRESS_UNAVAILABLE');
                }
                const transition = fn(structuredClone(value));
                validateGate(transition.state);
                const committed = await client.multi().set(this.key, JSON.stringify(transition.state)).exec();
                if (committed !== null) {
                    if (committed.some(([error]) => error !== null))
                        throw new YouTubeError('EGRESS_UNAVAILABLE');
                    return transition.result;
                }
            }
            throw new YouTubeError('EGRESS_UNAVAILABLE');
        }
        catch (error) {
            if (error instanceof YouTubeError)
                throw error;
            throw new YouTubeError('EGRESS_UNAVAILABLE');
        }
        finally {
            client.disconnect();
        }
    }
    /** Called only by the explicit platform-admin bootstrap command, never a worker or tenant tool. */
    async initialize(confirmedNoOtherWorker: boolean): Promise<boolean> {
        if (!confirmedNoOtherWorker)
            throw new YouTubeError('INVALID_INPUT');
        return (await this.root.set(this.key, JSON.stringify(initialGate()), 'NX')) === 'OK';
    }
}
