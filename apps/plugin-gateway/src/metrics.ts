/** Minimal Prometheus text-format counters; no labels carry request-controlled strings. */
export class GatewayMetrics {
  readonly #counters = new Map<string, number>()
  inflight = 0
  draining = false

  increment(name: string, labels: Readonly<Record<string, string>> = {}): void {
    const key = `${name}${formatLabels(labels)}`
    this.#counters.set(key, (this.#counters.get(key) ?? 0) + 1)
  }

  render(): string {
    const lines = [...this.#counters.entries()]
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([key, value]) => `${key} ${value}`)
    lines.push(`plugin_gateway_inflight_requests ${this.inflight}`)
    lines.push(`plugin_gateway_draining ${this.draining ? 1 : 0}`)
    return `${lines.join('\n')}\n`
  }
}

const formatLabels = (labels: Readonly<Record<string, string>>): string => {
  const entries = Object.entries(labels).sort(([left], [right]) => left.localeCompare(right))
  if (entries.length === 0) return ''
  return `{${entries.map(([key, value]) => `${key}="${value.replace(/[^a-z0-9_-]/giu, '_')}"`).join(',')}}`
}
