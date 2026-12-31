/** Keep the legacy and v2 envelopes on one route while serializing both by allowlist. */
export function dualIdentityResponse(legacy: Record<string, unknown>, v2: Record<string, unknown>) {
  const { $defs, definitions, $schema, ...v2Body } = v2
  return {
    ...($defs ? { $defs } : {}),
    ...(definitions ? { definitions } : {}),
    oneOf: [legacy, v2Body],
  }
}
