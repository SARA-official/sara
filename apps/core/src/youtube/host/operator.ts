/** Root/operator CLI. Never imported by the web API or exposed as a model tool. */
import Redis from 'ioredis';
import { RedisGateStore } from './RedisGateStore';
import { EgressSerializer } from '../serializer';
async function main() {
    const [command, generation, confirmation] = process.argv.slice(2);
    const url = process.env.SARA_YOUTUBE_REDIS_URL ?? process.env.REDIS_URL;
    if (!url)
        throw new Error('Set the root-managed Redis URL. No default server is guessed.');
    const client = new Redis(url, { lazyConnect: true, enableOfflineQueue: false, maxRetriesPerRequest: 1 });
    await client.connect();
    try {
        const store = new RedisGateStore(client, process.env.SARA_YOUTUBE_EGRESS_KEY ?? 'sara:youtube:physical-egress:v1');
        const gate = new EgressSerializer(store);
        if (command === 'status') {
            const s = await gate.snapshot();
            console.log(JSON.stringify({ ...s, waiting_count: Object.keys(s.waiting).length, waiting: undefined }, null, 2));
            return;
        }
        if (command === 'initialize' && generation === '--confirmed-all-extractors-stopped') {
            console.log(JSON.stringify({ initialized: await store.initialize(true) }));
            return;
        }
        if (command === 'recover' && generation && confirmation === '--confirmed-former-owner-stopped') {
            await gate.recover(generation, true, 30 * 60 * 1000);
            console.log('Recovered with 30-minute cooldown.');
            return;
        }
        throw new Error('Usage: status | initialize --confirmed-all-extractors-stopped | recover <generation> --confirmed-former-owner-stopped');
    }
    finally {
        await client.quit();
    }
}
main().catch(error => { console.error(error instanceof Error ? error.message : 'Operator action failed.'); process.exitCode = 1; });
