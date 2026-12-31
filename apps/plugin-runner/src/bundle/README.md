# Production bundle authority boundary

Production import and resolution are intentionally unavailable in this package slice. The public
factories fail with `PRODUCTION_AUTHORITY_UNAVAILABLE` before reading an archive, consulting a
lookup, or touching bundle storage. This is a security boundary, not a temporary test fixture.

A production success path requires two owning integrations that do not exist in this repository:

1. An authenticated Core transport must return the publisher key and release-eligibility decision
   with runtime-nominal provenance. Both proofs must bind the release ID, plugin version ID, plugin
   slug and version, archive hash and length, exact content-tree and evidence hashes, signature
   payload and value, trust-store identity and revision, publisher instance, publication ID, and
   atomic-switch identity. The issuer and mint must remain module-private; no caller-selected port,
   public registration hook, deep import, or structural truth flag may authorize a bundle.
2. An OS-owned sealer must publish the validated release into a root owned by a UID distinct from
   the Runner and expose that root to the Runner through a read-only mount. It must revalidate the
   root and release UID, mode, device, inode, and complete content snapshot after publication, then
   provide a runtime-nominal sealed-root attestation to the same private composition. `chmod(2)`
   alone is not an immutability control because the owning UID can reverse it.

`ContentAddressedBundleStore` is deliberately limited to unsealed filesystem mechanics. It applies
defense-in-depth modes, no-follow opens, ownership/device/inode checks, complete post-rename
readback, and quarantine-on-drift. Node does not expose Linux `openat2(2)` with
`RESOLVE_BENEATH`; the store therefore rechecks path identities around operations, but its output
is never an `AttestedPluginBundle` and must not be used for execution.

An `existing_unsealed` result only proves that the current mechanical archive and persisted content
snapshot match. The future production importer must reauthorize identical bytes against Core and
the current trust-store/publication context before returning executable trust.

The public real-tgz success gate remains pending until both integrations exist. Tests in this slice
cover real-tgz parsing and unsealed storage separately, and assert that production import and
resolution remain blocked even when callers provide structural look-alikes.
