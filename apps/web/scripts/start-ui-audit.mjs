import { chromium } from '@playwright/test'
import fs from 'node:fs/promises'
import path from 'node:path'
import { readTestUrl, requireTestEnv } from './test-runtime-config.mjs'

const OUTPUT_DIR = process.env.START_AUDIT_DIR || '/tmp/start-ui-audit'
const AUDIT_VIEW = process.env.START_AUDIT_VIEW || 'default'

async function ensureDir(dir) {
  await fs.mkdir(dir, { recursive: true })
}

async function login(page, auth, baseUrl) {
  console.log('STEP login: goto')
  await page.goto(`${baseUrl}/login`, { waitUntil: 'domcontentloaded' })
  await page.waitForSelector('#email')
  await page.waitForSelector('#password')
  await page.waitForTimeout(2500)
  console.log('STEP login: fill form')
  await page.fill('input[name="email"], input[type="email"], #email', auth.email)
  await page.fill('input[name="password"], input[type="password"], #password', auth.password)
  await page.waitForTimeout(250)
  console.log('STEP login: submit')
  await Promise.all([
    page.waitForURL((url) => !url.pathname.startsWith('/login'), { timeout: 30000 }),
    page.locator('button[type="submit"]').click(),
  ])
  await page.waitForTimeout(2000)
  console.log('STEP login: done', page.url())
}

async function collectAudit(page, baseUrl) {
  console.log('STEP audit: goto start')
  await page.goto(`${baseUrl}/`, { waitUntil: 'domcontentloaded' })
  await page.waitForTimeout(3000)
  if (AUDIT_VIEW === 'customize') {
    console.log('STEP audit: open customize')
    await page.locator('button:has-text("Customize")').click()
    await page.waitForTimeout(1500)
  }
  console.log('STEP audit: collect', page.url())

  return page.evaluate(() => {
    const asText = (value) => (typeof value === 'string' ? value.trim().replace(/\s+/g, ' ') : '')
    const sections = Array.from(document.querySelectorAll('section, article, main section')).map(
      (node) => ({
        tag: node.tagName.toLowerCase(),
        text: asText(node.textContent || ''),
        classes: node.className || '',
      })
    )

    const buttons = Array.from(document.querySelectorAll('button, a'))
      .slice(0, 120)
      .map((node) => {
        const style = window.getComputedStyle(node)
        return {
          text: asText(node.textContent || ''),
          tag: node.tagName.toLowerCase(),
          classes: node.className,
          color: style.color,
          background: style.backgroundColor,
          border: style.borderColor,
        }
      })

    const images = Array.from(document.querySelectorAll('img')).map((node) => ({
      alt: node.getAttribute('alt'),
      src: node.getAttribute('src'),
      width: node.clientWidth,
      height: node.clientHeight,
    }))

    const headings = Array.from(document.querySelectorAll('h1, h2, h3')).map((node) => ({
      tag: node.tagName.toLowerCase(),
      text: asText(node.textContent || ''),
    }))

    return {
      url: window.location.href,
      title: document.title,
      headings,
      sections,
      buttons,
      images,
      bodyText: asText(document.body.innerText || '').slice(0, 5000),
    }
  })
}

async function main() {
  const baseUrl = readTestUrl('PLAYWRIGHT_BASE_URL', 'http://127.0.0.1:3000')
  const auth = {
    email: requireTestEnv('SARA_E2E_EMAIL').trim(),
    password: requireTestEnv('SARA_E2E_PASSWORD'),
  }

  await ensureDir(OUTPUT_DIR)
  const browser = await chromium.launch({ headless: true })
  const context = await browser.newContext({
    viewport: { width: 1920, height: 1080 },
    deviceScaleFactor: 1,
  })
  const page = await context.newPage()

  try {
    await login(page, auth, baseUrl)
    const audit = await collectAudit(page, baseUrl)
    const stamp = Date.now()
    const screenshotPath = path.join(OUTPUT_DIR, `start-${AUDIT_VIEW}-${stamp}.png`)
    const jsonPath = path.join(OUTPUT_DIR, `start-${AUDIT_VIEW}-${stamp}.json`)
    await page.screenshot({ path: screenshotPath, fullPage: true })
    await fs.writeFile(jsonPath, JSON.stringify({ screenshotPath, ...audit }, null, 2), 'utf8')
    console.log(JSON.stringify({ screenshotPath, jsonPath, url: audit.url }, null, 2))
  } finally {
    await context.close()
    await browser.close()
  }
}

main().catch((error) => {
  console.error('UI audit failed:', error instanceof Error ? error.message : 'Unknown error')
  process.exitCode = 1
})
