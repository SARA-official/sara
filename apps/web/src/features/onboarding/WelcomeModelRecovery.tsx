'use client'

import { Alert, Button, Card } from '@/design-system'
import type { WelcomeLocale } from './model'
import type { WelcomeCardProps } from './WelcomeModelCards'
import { welcomeProblemText } from './welcome-problems'
import rows from './ButtonRow.module.css'
import styles from './WelcomeScreen.module.css'

const retryText: Record<WelcomeLocale, string> = {
  en: 'Retry model discovery',
  de: 'Modellsuche erneut versuchen',
  'zh-Hans': '重新搜索模型',
  es: 'Volver a buscar modelos',
  'pt-BR': 'Buscar modelos novamente',
  fr: 'Relancer la recherche de modèles',
  ja: 'モデルを再検索する',
  ko: '모델 다시 검색',
  'zh-Hant': '重新搜尋模型',
  ru: 'Повторить поиск моделей',
  id: 'Cari model lagi',
  tr: 'Modelleri yeniden ara',
  it: 'Ripeti la ricerca dei modelli',
  pl: 'Wyszukaj modele ponownie',
}

export function WelcomeModelRecovery({ state, text, pending, run }: WelcomeCardProps) {
  const provider = state.providers?.find(candidate => candidate.id === state.selectedProviderId)

  return (
    <Card size="lg">
      <div className={styles.card}>
        <h2>{provider?.label ?? text.model}</h2>
        <Alert tone="warning">{state.problem ? welcomeProblemText(state.problem, state) : text.modelNotReady}</Alert>
        <div className={rows.row}>
          {state.problem === 'key'
            // Searching again with a refused key cannot work.
            ? <Button loading={pending} onClick={() => void run({ type: 'back-to-model-connection' })}>{text.enterKey}</Button>
            : <>
              <span className={rows.out}><Button variant="ghost" disabled={pending} onClick={() => void run({ type: 'back-to-model-connection' })}>{text.back}</Button></span>
              <Button loading={pending} onClick={() => void run({ type: 'retry-model-discovery' })}>{retryText[state.locale]}</Button>
            </>}
        </div>
      </div>
    </Card>
  )
}
