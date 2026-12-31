# apps/core/src/services/chat

## Stopped reply recovery input

`chatSemanticMessages.collectStoppedChatReply` bounds the estimated complete provider input to
`min(effective context threshold, 29_999)`, including the exact pinned owner prefix, request and
retained background result. The separate recovery limit does not change the MAIN threshold or
reply output allowance. Existing paired whole-step withdrawal replaces source bodies with
explicit pointers; original evidence remains in run Details. An oversized fixed envelope fails
before dispatch, with no silent request, owner-prefix or retained-result trimming.

Only a persisted `system` source confirmed by `verifiedProactiveWake` uses a short stopped-request
reference. The reference names the actual message, run and wake event; it claims no terminal wake
outcome, since recovery may precede that receipt. User text and unverified sources remain exact.
`recovery_wire` records the recovery limit, effective MAIN threshold, fixed/input estimates and
request projection separately. Provider total/cache/new usage still requires a real provider
receipt; the character estimate is neither a tokenizer guarantee nor proof of successful recovery.

The interim paragraph keeps recovery bookkeeping IDs/pointers in Details rather than exposing
them as user-facing prose. This instruction leaves the pinned owner prefix unchanged.
