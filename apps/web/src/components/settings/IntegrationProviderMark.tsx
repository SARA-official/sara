'use client'

import { useState } from 'react'
import { cn } from '@/lib/utils'
import styles from './IntegrationsHub.module.css'

const BRANDS: Record<string, string> = {
  brave: 'brave.svg',
  serper: 'serper.png',
  deepseek: 'deepseek.png',
  qwen: 'qwen.png',
  zai: 'zai.png',
  'z.ai': 'zai.png',
  openai: 'openai.png',
  google: 'google-gemini.svg',
  gemini: 'google-gemini.svg',
  anthropic: 'anthropic.png',
  moco: 'moco.png',
  pipedrive: 'pipedrive.png',
  dolibarr: 'dolibarr.png',
}

/** Locally served marks from the reference logo URLs; unknown providers keep a readable fallback. */
export function IntegrationProviderMark({
  provider,
  label,
  small = false,
  baseUrl,
}: {
  provider: string
  label: string
  small?: boolean
  baseUrl?: string | null
}) {
  const [failed, setFailed] = useState(false)
  let brand = provider.toLowerCase()
  if (!BRANDS[brand] && baseUrl) {
    try {
      const host = new URL(baseUrl).hostname
      const domains: Record<string, string> = {
        'deepseek.com': 'deepseek',
        'aliyuncs.com': 'qwen',
        'z.ai': 'zai',
        'openai.com': 'openai',
        'generativelanguage.googleapis.com': 'google',
        'anthropic.com': 'anthropic',
        'mocoapp.com': 'moco',
        'pipedrive.com': 'pipedrive',
        'dolibarr.org': 'dolibarr',
      }
      brand =
        Object.entries(domains).find(
          ([domain]) => host === domain || host.endsWith(`.${domain}`)
        )?.[1] || brand
    } catch {
      /* A provider without a recognized URL keeps its fallback. */
    }
  }
  const asset = BRANDS[brand]
  return (
    <span
      aria-hidden="true"
      className={cn(styles.mark, styles.markText, small && styles.markSmall)}
    >
      {asset && !failed ? (
        <img
          src={`/integrations/brands/${asset}`}
          alt=""
          width={small ? 16 : 18}
          height={small ? 16 : 18}
          onError={() => setFailed(true)}
        />
      ) : (
        label
          .replace(/[^a-z0-9]/gi, '')
          .slice(0, 2)
          .toUpperCase()
      )}
    </span>
  )
}
