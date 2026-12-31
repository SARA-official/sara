import type { ChartTheme } from './design'

/** Vega requires resolved colors and lengths, so CSS remains the live authority, including custom themes. */
export function readChartTheme(host: HTMLElement): ChartTheme {
  const probe = document.createElement('span')
  probe.style.display = 'none'
  host.append(probe)
  const color = (token: string) => {
    probe.style.color = `hsl(var(${token}))`
    return getComputedStyle(probe).color
  }
  const size = (token: string) => {
    probe.style.fontSize = `var(${token})`
    return Number.parseFloat(getComputedStyle(probe).fontSize)
  }
  const theme: ChartTheme = {
    name:
      document.documentElement.dataset.theme ??
      (document.documentElement.classList.contains('dark') ? 'dark' : 'light'),
    background: color('--sara-color-bg-surface'),
    text: color('--sara-color-text-primary'),
    textMuted: color('--sara-color-text-secondary'),
    grid: color('--sara-color-border-quiet'),
    axis: color('--sara-color-border-default'),
    series: [
      '--sara-color-agent-accent',
      '--sara-color-human-attention',
      '--sara-color-text-link',
      '--sara-color-status-danger-text',
      '--sara-color-text-secondary',
    ].map(color),
    fontFamily: getComputedStyle(host).fontFamily,
    fontSizes: {
      title: size('--sara-text-subsection-title-size'),
      subtitle: size('--sara-text-body-size'),
      label: size('--sara-text-body-size'),
      legend: size('--sara-text-metadata-size'),
    },
    barCornerRadius: size('--sara-radius-xs'),
    barBandPaddingInner: 0.22,
    tooltip: {
      background: color('--sara-color-bg-surface-raised'),
      text: color('--sara-color-text-primary'),
      border: color('--sara-color-border-default'),
    },
  }
  probe.remove()
  return theme
}
