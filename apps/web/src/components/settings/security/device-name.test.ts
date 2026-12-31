import { expect, it } from 'vitest'

import { readUserAgent } from './device-name'

const webkit = 'AppleWebKit/605.1.15 (KHTML, like Gecko)'
const blink = 'AppleWebKit/537.36 (KHTML, like Gecko)'

it.each([
  [`Mozilla/5.0 (iPhone; CPU iPhone OS 18_7 like Mac OS X) ${webkit} Version/26.5 Mobile/15E148 Safari/604.1`, 'Safari', 'iphone'],
  [`Mozilla/5.0 (iPhone; CPU iPhone OS 26_5_0 like Mac OS X) ${webkit} CriOS/159.0.8154.57 Mobile/15E148 Safari/604.1`, 'Chrome', 'iphone'],
  [`Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) ${blink} Chrome/159.0.0.0 Safari/537.36`, 'Chrome', 'mac'],
  [`Mozilla/5.0 (Windows NT 10.0; Win64; x64) ${blink} Chrome/159.0.0.0 Safari/537.36 Edg/159.0.0.0`, 'Edge', 'windows'],
  ['Mozilla/5.0 (X11; Linux x86_64; rv:146.0) Gecko/20100101 Firefox/146.0', 'Firefox', 'linux'],
  [`Mozilla/5.0 (Linux; Android 16; Pixel 9) ${blink} Chrome/159.0.0.0 Mobile Safari/537.36`, 'Chrome', 'androidPhone'],
  [`Mozilla/5.0 (Linux; Android 16; SM-X910) ${blink} SamsungBrowser/29.0 Chrome/136.0.0.0 Safari/537.36`, 'Samsung Internet', 'androidTablet'],
  ['Something/1.0', null, null],
  [null, null, null],
])('%s', (userAgent, browser, device) => {
  expect(readUserAgent(userAgent)).toEqual({ browser, device })
})
