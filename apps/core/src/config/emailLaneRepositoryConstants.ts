// Leaf module (no imports): constants the central email repository needs from lanes and services.
// The repository must not value-import heartbeat lanes or services: that closes import cycles at Core boot
// (PreparedWorkLedgerService used before initialization). The original modules re-export these names.
export const ENRICHMENT_KEEP_GATE_DECISIONS = ['keep_low', 'keep_normal', 'keep_high'] as const
export const DEFAULT_ABANDONED_SPAM_LEASE_RECOVERY_DAYS = 7
export const ABANDONED_SPAM_LEASE_GRACE_MULTIPLIER = 3
export const ABANDONED_GATE_LEASE_GRACE_MULTIPLIER = 3
export const DEFAULT_ABANDONED_LEASE_RECOVERY_DAYS = 60
export const EMAIL_GATE_LANE_A_SETTINGS_KEY = 'email_gate_lane_a'
export const SEMANTIC_FAILURE_STATUSES = ['unavailable', 'pending_retry'] as const
