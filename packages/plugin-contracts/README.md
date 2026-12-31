# `@sara/plugin-contracts`

The checked `plugin-manifest.schema.json` is a strict Draft 2020-12 **structural** schema. It validates representable field shapes, safe paths, limits, and enums. JSON Schema alone does not validate handler cross-references, uniqueness, hook-to-invocation compatibility, embedded JSON Schemas, or settings defaults against those embedded schemas.

Every server, CLI, packager, and runtime activation path must call `validatePluginManifestForActivation(value)`. A successful structural JSON Schema result is never activation eligibility. The two-phase API returns `activation_eligible: true` only after both structural and semantic validation pass.

The generated manifest schema repeats this requirement in `$comment` and `x-sara-semantic-validator`. Its stable `SARA-MANIFEST-SEM-*` rule IDs identify the required semantic checks.

Release eligibility helpers validate only contract shape and Core attestation linkage. They do not cryptographically verify a signature; only attestations produced by Core's trusted verifier may be accepted.

## HostEvent v1 sequence and digest contract

`HostEventSchema` producer sequences are positive and 1-based. The zero value is reserved for
cursor sentinels before the first event, including `highest_contiguous_sequence`,
`authoritative_highest_contiguous_sequence`, and `last_acknowledged_sequence`. Missing and resend
sequence lists contain event sequence numbers, so their values are also positive.

Consumers must use the exported `sha256HostEventV1(event)` helper for event identity or integrity
digests. It validates the complete HostEvent v1 envelope and hashes the UTF-8 canonical JSON form;
hashing only `data` or using ordinary `JSON.stringify` is not the HostEvent v1 digest contract.

This corrects an undeployed contract and does not bump the contract version or require a database
migration. If a persisted or deployed HostEvent v1 with `producer.sequence: 0` is ever found,
quarantine it and stop ingestion. Do not rewrite, coerce, or reinterpret it as v1; any compatibility
or migration path must be explicit and versioned as a new contract.
