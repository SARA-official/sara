import type { WelcomeLocale, WelcomeModel } from './model'

export type WelcomeModelRole = 'main' | 'background' | 'decision'

interface QuantityRange { minimum: number; maximum: number }
export type WelcomeUsageAssumption =
  | { period: 'day'; split: 'unknown'; totalTokens: QuantityRange }
  | { period: 'day'; split: 'known'; inputTokens: QuantityRange; outputTokens: QuantityRange }

export const welcomeModelUsage: Readonly<Record<WelcomeModelRole, WelcomeUsageAssumption | null>> = {
  main: null,
  background: { period: 'day', split: 'unknown', totalTokens: { minimum: 10_000_000, maximum: 30_000_000 } },
  decision: null,
}

type CostEstimate = { amount: QuantityRange | null; complete: boolean }
type ModelPrices = Pick<WelcomeModel, 'inputPricePerMillionUsd' | 'outputPricePerMillionUsd'>

function sum(left: QuantityRange, right: QuantityRange): QuantityRange {
  return { minimum: left.minimum + right.minimum, maximum: left.maximum + right.maximum }
}

function knownRate(rate: number | null): rate is number {
  return rate !== null && Number.isFinite(rate) && rate >= 0
}

export function estimateWelcomeDailyCost(model: ModelPrices, usage: WelcomeUsageAssumption | null): CostEstimate {
  if (!usage) return { amount: null, complete: false }
  const { inputPricePerMillionUsd: input, outputPricePerMillionUsd: output } = model
  if (usage.split === 'unknown') {
    if (!knownRate(input) || !knownRate(output)) return { amount: null, complete: false }
    // Both rates use the same currency and per-million unit. These are bounds
    // over all possible splits, rather than a prediction of which split occurs.
    return {
      amount: {
        minimum: usage.totalTokens.minimum * Math.min(input, output) / 1_000_000,
        maximum: usage.totalTokens.maximum * Math.max(input, output) / 1_000_000,
      },
      complete: true,
    }
  }
  const legs = [[usage.inputTokens, input], [usage.outputTokens, output]] as const
  const priced = legs.flatMap(([tokens, rate]) => knownRate(rate) ? [{
    minimum: tokens.minimum * rate / 1_000_000,
    maximum: tokens.maximum * rate / 1_000_000,
  }] : [])
  return {
    amount: priced.length ? priced.reduce(sum) : null,
    complete: legs.every(([tokens, rate]) => tokens.maximum === 0 || knownRate(rate)),
  }
}

export function estimateWelcomeCombination(models: Partial<Record<WelcomeModelRole, ModelPrices>>): CostEstimate {
  const estimates = (Object.keys(welcomeModelUsage) as WelcomeModelRole[]).flatMap(role => {
    const model = models[role]
    return model ? [estimateWelcomeDailyCost(model, welcomeModelUsage[role])] : []
  })
  const known = estimates.flatMap(estimate => estimate.amount ? [estimate.amount] : [])
  return {
    amount: known.length ? known.reduce(sum) : null,
    complete: estimates.length > 0 && estimates.every(estimate => estimate.complete && estimate.amount !== null),
  }
}

const copy: Record<WelcomeLocale, readonly [
  details: string, proposal: string, dailyTotal: string, missingSplit: string, missingUsage: string,
]> = {
  en: ['Usage and pricing', 'Proposed daily budget (USD)', 'About {min}–{max} total tokens per day during active use.', 'A daily cost estimate needs the split between input and output tokens.', 'A daily cost estimate needs an expected usage volume.'],
  de: ['Nutzung und Preise', 'Vorgeschlagenes Tagesbudget (USD)', 'Bei aktiver Nutzung etwa {min}–{max} Tokens pro Tag insgesamt.', 'Für eine tägliche Kostenschätzung fehlt die Aufteilung in Eingabe- und Ausgabetokens.', 'Für eine tägliche Kostenschätzung fehlt ein Richtwert für die Nutzung.'],
  'zh-Hans': ['用量和价格', '建议每日预算（美元）', '在活跃使用时，每天总计约 {min}–{max} 个令牌。', '要估算每日费用，需要知道输入与输出令牌的比例。', '要估算每日费用，需要有预计用量。'],
  es: ['Uso y precios', 'Presupuesto diario sugerido (USD)', 'En uso activo, unos {min}–{max} tokens al día en total.', 'Para estimar el coste diario, hace falta saber cuántos tokens son de entrada y cuántos de salida.', 'Para estimar el coste diario, hace falta una previsión de uso.'],
  'pt-BR': ['Uso e preços', 'Orçamento diário sugerido (USD)', 'Com uso ativo, cerca de {min}–{max} tokens por dia no total.', 'Para estimar o custo diário, é preciso saber a proporção de tokens de entrada e saída.', 'Para estimar o custo diário, é preciso saber o volume de uso esperado.'],
  fr: ['Utilisation et tarifs', 'Budget quotidien proposé (USD)', 'En utilisation active, environ {min}–{max} jetons par jour au total.', 'Pour estimer le coût quotidien, il faut connaître la répartition des jetons en entrée et en sortie.', 'Pour estimer le coût quotidien, il faut connaître le volume d’utilisation prévu.'],
  ja: ['使用量と料金', '1 日の推奨予算（USD）', '頻繁に使う場合、1 日あたりの合計は約 {min}〜{max} トークンです。', '1 日の費用を見積もるには、入力と出力のトークンの内訳が必要です。', '1 日の費用を見積もるには、使用量の目安が必要です。'],
  ko: ['사용량과 요금', '제안 일일 예산(USD)', '활발히 사용할 경우 하루 총 약 {min}~{max} 토큰이 필요해요.', '일일 비용을 추정하려면 입력과 출력 토큰의 비율을 알아야 해요.', '일일 비용을 추정하려면 예상 사용량을 알아야 해요.'],
  'zh-Hant': ['用量與價格', '建議每日預算（美元）', '在頻繁使用時，每日總計約 {min}–{max} 個權杖。', '要估算每日費用，需要知道輸入與輸出權杖的比例。', '要估算每日費用，需要有預計用量。'],
  ru: ['Использование и цены', 'Предлагаемый дневной бюджет (USD)', 'При активном использовании — примерно {min}–{max} токенов в день суммарно.', 'Для оценки дневной стоимости нужно знать долю входных и выходных токенов.', 'Для оценки дневной стоимости нужен прогноз объёма использования.'],
  id: ['Penggunaan dan harga', 'Saran anggaran harian (USD)', 'Saat digunakan secara aktif, totalnya sekitar {min}–{max} token per hari.', 'Untuk memperkirakan biaya harian, perlu diketahui pembagian token masukan dan keluaran.', 'Untuk memperkirakan biaya harian, perlu diketahui perkiraan volume penggunaan.'],
  tr: ['Kullanım ve fiyatlar', 'Önerilen günlük bütçe (USD)', 'Yoğun kullanımda günde toplam yaklaşık {min}–{max} belirteç.', 'Günlük maliyeti tahmin etmek için girdi ve çıktı belirteçlerinin dağılımını bilmek gerekir.', 'Günlük maliyeti tahmin etmek için beklenen kullanım miktarı gerekir.'],
  it: ['Utilizzo e prezzi', 'Budget giornaliero suggerito (USD)', 'Con un utilizzo attivo, circa {min}–{max} token al giorno in totale.', 'Per stimare il costo giornaliero serve conoscere la ripartizione tra token in ingresso e in uscita.', 'Per stimare il costo giornaliero serve conoscere il volume di utilizzo previsto.'],
  pl: ['Zużycie i ceny', 'Proponowany budżet dzienny (USD)', 'Przy aktywnym użyciu łącznie około {min}–{max} tokenów dziennie.', 'Do oszacowania dziennego kosztu potrzebny jest podział na tokeny wejściowe i wyjściowe.', 'Do oszacowania dziennego kosztu potrzebna jest prognoza zużycia.'],
}

export function welcomeModelCostText(locale: WelcomeLocale) {
  const [details, proposal, dailyTotal, missingSplit, missingUsage] = copy[locale]
  return { details, proposal, dailyTotal, missingSplit, missingUsage }
}

const estimateCopy: Record<WelcomeLocale, readonly [bounds: string, knownPart: string, total: string, unknownTotal: string]> = {
  en: ['Possible daily cost range', 'Known part of daily cost', 'Total daily cost', 'Total daily cost unavailable'],
  de: ['Mögliche tägliche Kostenspanne', 'Berechenbarer Teil der Tageskosten', 'Tägliche Gesamtkosten', 'Tägliche Gesamtkosten nicht berechenbar'],
  'zh-Hans': ['可能的每日费用范围', '每日费用的已知部分', '每日总费用', '无法估算每日总费用'],
  es: ['Rango de coste diario posible', 'Parte conocida del coste diario', 'Coste diario total', 'No se puede calcular el coste diario total'],
  'pt-BR': ['Faixa possível de custo diário', 'Parte conhecida do custo diário', 'Custo diário total', 'Custo diário total indisponível'],
  fr: ['Fourchette quotidienne possible', 'Part connue du coût quotidien', 'Coût quotidien total', 'Coût quotidien total indisponible'],
  ja: ['1 日の費用の範囲', '判明している 1 日の費用', '1 日の総費用', '1 日の総費用は算出できません'],
  ko: ['가능한 일일 비용 범위', '계산 가능한 일일 비용', '일일 총비용', '일일 총비용을 계산할 수 없어요'],
  'zh-Hant': ['可能的每日費用範圍', '每日費用的已知部分', '每日總費用', '無法估算每日總費用'],
  ru: ['Возможный диапазон дневных расходов', 'Известная часть дневных расходов', 'Общие дневные расходы', 'Общие дневные расходы оценить невозможно'],
  id: ['Rentang biaya harian yang mungkin', 'Bagian biaya harian yang diketahui', 'Total biaya harian', 'Total biaya harian belum tersedia'],
  tr: ['Olası günlük maliyet aralığı', 'Günlük maliyetin bilinen kısmı', 'Toplam günlük maliyet', 'Toplam günlük maliyet hesaplanamıyor'],
  it: ['Intervallo possibile del costo giornaliero', 'Quota nota del costo giornaliero', 'Costo giornaliero totale', 'Costo giornaliero totale non disponibile'],
  pl: ['Możliwy zakres dziennego kosztu', 'Znana część dziennego kosztu', 'Całkowity koszt dzienny', 'Całkowity koszt dzienny jest niedostępny'],
}

export function welcomeModelEstimateText(locale: WelcomeLocale) {
  const [bounds, knownPart, total, unknownTotal] = estimateCopy[locale]
  return { bounds, knownPart, total, unknownTotal }
}
