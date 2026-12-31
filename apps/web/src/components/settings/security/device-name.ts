/** In this order: Edge, Opera and Samsung also call themselves Chrome, and Chrome calls itself Safari. */
const BROWSERS = [
  [/\bEdg(?:e|A|iOS)?\//u, 'Edge'],
  [/\b(?:OPR|OPiOS|OPT)\//u, 'Opera'],
  [/\bSamsungBrowser\//u, 'Samsung Internet'],
  [/\b(?:Firefox|FxiOS)\//u, 'Firefox'],
  [/\b(?:Chrome|CriOS)\//u, 'Chrome'],
  [/\bVersion\/.*Safari\//u, 'Safari'],
] as const

const DEVICES = [
  [/\biPhone\b/u, 'iphone'],
  [/\biPad\b/u, 'ipad'],
  [/\bAndroid\b.*\bMobile\b/u, 'androidPhone'],
  [/\bAndroid\b/u, 'androidTablet'],
  [/\bMacintosh\b/u, 'mac'],
  [/\bWindows\b/u, 'windows'],
  [/\bCrOS\b/u, 'chromebook'],
  [/\bLinux\b/u, 'linux'],
] as const

export type DeviceKind = (typeof DEVICES)[number][1]

/** Browser and device from what the browser says about itself; null for what it does not say. */
export function readUserAgent(userAgent: string | null): { browser: string | null; device: DeviceKind | null } {
  const find = <T>(list: ReadonlyArray<readonly [RegExp, T]>) =>
    list.find(([pattern]) => pattern.test(userAgent ?? ''))?.[1] ?? null
  return { browser: find(BROWSERS), device: find(DEVICES) }
}

export const isHandheld = (device: DeviceKind | null) =>
  device === 'iphone' || device === 'ipad' || device === 'androidPhone' || device === 'androidTablet'
