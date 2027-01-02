# Development Control bridge foundation

The bridge package owns host-local Development Control protocol, redaction, inventory parsing, the
durable outbound spool, the command ledger and dispatcher, and the bridge process that connects them
to Core over loopback (see "Bridge process" below). It does not enroll a host or store enrollment
keys.

## Durable spool

`openSqliteDurableSpool` uses the Node.js `node:sqlite` API without a runtime flag. The package
therefore declares `>=22.13.0 <23.0.0`, dynamically imports the built-in module, and fails with
`DURABLE_SPOOL_UNAVAILABLE` if the runtime disables or omits it. Production must stay on the
declared Node major and validate the API before a runtime upgrade.

The store provides:

- synchronous SQLite transactions behind an asynchronous spool interface;
- store-owned monotonic sequence numbers and per-delivery fencing tokens;
- atomic idempotency and event-ID conflict detection;
- expired-lease recovery, deterministic exponential backoff, acknowledgement, and dead letters;
- bounded and depth-safe payload validation before canonicalization, bounded claim record/byte
  batches, record count, and SQLite page count;
- fail-closed reopen when current record or payload limits are lower than durable state;
- `DELETE` journaling, `synchronous=FULL`, exact schema identity, full index/UNIQUE integrity
  validation, and explicit hot-journal recovery coverage;
- a persistent quarantine marker and owner-only quarantine directory for corrupt committed state.

If SQLite COMMIT or a required post-COMMIT file/root validation fails, the mutating call throws
`DurableSpoolOutcomeIndeterminateError` and closes that connection. Callers must not immediately
retry: they reopen the same protected store and call `reconcile` for every record ID carried by the
error. This separates a known pre-COMMIT failure from a mutation whose acknowledgement was lost.

The configured root is a dedicated canonical absolute directory. The implementation requires mode
`0700`; every ancestor must be canonical, owned by the bridge UID or root, and not group/world
writable. Ancestor device/inode/owner/mode identities are rechecked around operations. The database
and marker use mode `0600`, and no-follow file opens bind checks to device and inode identities.
Node's SQLite constructor accepts a path rather than an already verified file descriptor, so the
remaining deployment assumption is explicit: the bridge runs under a dedicated OS identity and no
untrusted process shares that UID. These checks do not claim to defend against a hostile same-UID
process or make path validation and SQLite's path open one kernel-atomic operation.

SQLite's maximum page count bounds the primary database. Crash journals can temporarily require up
to one additional database-sized allocation; deployments must reserve that headroom. When a limit
is reached, enqueue fails closed and existing records remain durable.

## Bridge process (dev-preview round trip)

`src/main.ts` is the runnable bridge: `node plugins/dev-control/dist/bridge/src/main.js --config
<absolute path>`. It refuses to start unless the configuration file and the host key file are
regular files owned by the bridge's user with no group or other permission bits (checked and read
through one descriptor), `core_url` is an `http://` loopback origin, and every field validates
(`src/bridge-config.ts`). It then opens the SQLite command ledger (`<state_directory>/ledger`) and
the SQLite result spool (`<state_directory>/spool`), re-queues every terminal ledger result whose
spool record is missing (`reconcileTerminalResults`), and loops until SIGTERM or SIGINT:

1. **Poll** — a host-signed `heartbeat` to `POST /bridge/v1/heartbeat`; Core answers with the host's
   pending Core-signed command envelopes. The heartbeat is the poll; no request type outside
   `@sara/plugin-contracts` is used.
2. **Dispatch** — each envelope goes through `BridgeCommandDispatcher.receive`. Only an
   `adapter.probe` signed as `operator` or `admin` is authorised (`probeOnlyCommandAuthority`).
   Both engine adapters are `FailClosedEngineAdapter`: every probe is answered with the terminal
   failure `ADAPTER_UNAVAILABLE` and nothing is spawned.
3. **Drain** — spooled results are signed at send time with a fresh nonce and posted to
   `POST /bridge/v1/commands/result`. 2xx acknowledges; 400/403/404/409/413/422 dead-letters with the
   refusal code; anything else (Core down, 5xx, a host not yet enrolled) retries with the spool's
   backoff. A spool storage error stops the process.

Configuration (`bridge.json`, mode 0600):

```json
{
  "core_url": "http://127.0.0.1:3041",
  "host_id": "<uuid enrolled in Core>",
  "project_key": "<project key enrolled in Core>",
  "host_key": { "key_id": "<host key id>", "private_key_path": "/abs/host-ed25519.pem" },
  "command_key": { "key_id": "<Core command key id>", "public_key_base64": "<raw Ed25519>" },
  "state_directory": "/abs/state",
  "poll_interval_ms": 5000
}
```

A terminal result is spooled under `command-result:terminal:<command_id>`, which is what lets a
restart find a terminal result the ledger committed but the spool never received. A recovered
result carries the ledger's failure code and an explicit recovery message; the original message
and any success detail are not retained by the ledger. Waivers have no protocol result message and
are not re-sent.

Core side: the routes answer only on a Core process whose root-managed identity is
`SARA_RUNTIME_ENVIRONMENT=dev` and `SARA_PROCESS_NAME=sara-core-dev-preview`
(`hostBridgeAllowed` in `apps/core/src/plugins/host-bridge/config.ts`); Demo, production and an
unidentified process are refused. `SARA_PLUGIN_HOST_BRIDGE_CONFIG` names the enrollment file, which
must be owned by Core's user and writable only by it; the command key file must be owner-only.
`SARA_PLUGIN_HOST_BRIDGE_CONFIG` is not yet in the internal deployment runtime allowlist,
so dev-preview cannot be configured through a deploy until it is. `/bridge/v1/*` is not routed by
Caddy on dev.hosted-sara.example; the bridge reaches the dev-preview Core on loopback `3041`.

Still deferred: the enrollment endpoint (Core enrolls a host by static configuration), heartbeat
scheduling separate from polling, cancel/waiver messages, run/job identities, service templates,
revocation, and every engine adapter that actually executes something.
