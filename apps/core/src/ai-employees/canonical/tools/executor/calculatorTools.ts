import type { CanonicalAgentExecutorContext } from './shared'
import { validationError } from './errors'

export type CalculatorPayload = {
  operation: 'arithmetic'
  /** Decimal point, + - * /, parentheses, postfix %, and round(expression, places). */
  expression: string
  decimal_places?: number
  currency?: string
  locale?: 'de-DE' | 'en-US'
} | {
  operation: 'date_difference'
  /** YYYY-MM-DD or an ISO timestamp with an explicit Z/offset. */
  start: string
  end: string
  unit?: 'milliseconds' | 'seconds' | 'minutes' | 'hours' | 'days'
  decimal_places?: number
}

type Rational = { numerator: bigint; denominator: bigint }

function fraction(numerator: bigint, denominator = 1n): Rational {
  if (denominator === 0n) throw new Error('Division by zero is not defined.')
  if (denominator < 0n) { numerator = -numerator; denominator = -denominator }
  let a = numerator < 0n ? -numerator : numerator
  let b = denominator
  while (b !== 0n) [a, b] = [b, a % b]
  return { numerator: numerator / a, denominator: denominator / a }
}

function decimal(value: string): Rational {
  const [whole, fractional = ''] = value.split('.')
  return fraction(BigInt(`${whole || '0'}${fractional}`), 10n ** BigInt(fractional.length))
}

function decimalPlaces(value: unknown = 2): number {
  if (!Number.isInteger(value) || Number(value) < 0 || Number(value) > 20) {
    throw new Error('decimal_places must be an integer from 0 through 20.')
  }
  return Number(value)
}

/** Fixed-point string; ties round away from zero, including negative amounts. */
function rounded(value: Rational, places: number): string {
  const scale = 10n ** BigInt(places)
  const absolute = value.numerator < 0n ? -value.numerator : value.numerator
  const units = (absolute * scale * 2n + value.denominator) / (value.denominator * 2n)
  const digits = units.toString().padStart(places + 1, '0')
  const sign = value.numerator < 0n && units !== 0n ? '-' : ''
  return places ? `${sign}${digits.slice(0, -places)}.${digits.slice(-places)}` : `${sign}${digits}`
}

function exactDecimal(value: Rational): string | null {
  let denominator = value.denominator
  let twos = 0, fives = 0
  while (denominator % 2n === 0n) { denominator /= 2n; twos++ }
  while (denominator % 5n === 0n) { denominator /= 5n; fives++ }
  if (denominator !== 1n) return null
  const places = Math.max(twos, fives)
  return rounded(value, places)
}

/** A deliberately small arithmetic grammar. Nothing is compiled or evaluated as JavaScript. */
class Expression {
  private offset = 0
  private depth = 0
  constructor(private readonly source: string) {
    if (!source.trim() || source.length > 2000) {
      throw new Error('expression must contain 1 through 2000 characters; split larger calculations explicitly.')
    }
  }
  parse(): Rational {
    const result = this.sum()
    this.space()
    if (this.offset !== this.source.length) this.invalid()
    return result
  }
  private invalid(): never {
    throw new Error('Use decimal points, + - * /, parentheses, postfix %, or round(expression, places); no code or variables.')
  }
  private space() { while (/\s/.test(this.source[this.offset] ?? '') && this.offset < this.source.length) this.offset++ }
  private take(token: string): boolean {
    this.space()
    if (!this.source.startsWith(token, this.offset)) return false
    this.offset += token.length
    return true
  }
  private sum(): Rational {
    let left = this.product()
    while (true) {
      const subtract = this.take('-')
      if (!subtract && !this.take('+')) return left
      const right = this.product()
      left = fraction(left.numerator * right.denominator + (subtract ? -1n : 1n) * right.numerator * left.denominator,
        left.denominator * right.denominator)
    }
  }
  private product(): Rational {
    let left = this.unary()
    while (true) {
      const divide = this.take('/')
      if (!divide && !this.take('*')) return left
      const right = this.unary()
      left = divide ? fraction(left.numerator * right.denominator, left.denominator * right.numerator)
        : fraction(left.numerator * right.numerator, left.denominator * right.denominator)
    }
  }
  private unary(): Rational {
    if (++this.depth > 64) throw new Error('Expression nesting exceeds 64 levels; split this calculation explicitly.')
    try {
      if (this.take('+')) return this.unary()
      if (this.take('-')) {
        const value = this.unary()
        return fraction(-value.numerator, value.denominator)
      }
      let value: Rational
      if (this.take('round')) {
        if (!this.take('(')) this.invalid()
        value = this.sum()
        if (!this.take(',')) this.invalid()
        this.space()
        const places = /^\d+/.exec(this.source.slice(this.offset))?.[0]
        if (!places) this.invalid()
        this.offset += places.length
        if (!this.take(')')) this.invalid()
        const text = rounded(value, decimalPlaces(Number(places)))
        const magnitude = decimal(text.startsWith('-') ? text.slice(1) : text)
        value = text.startsWith('-') ? fraction(-magnitude.numerator, magnitude.denominator) : magnitude
      } else if (this.take('(')) {
        value = this.sum()
        if (!this.take(')')) this.invalid()
      } else {
        this.space()
        const literal = /^(?:\d+(?:\.\d*)?|\.\d+)/.exec(this.source.slice(this.offset))?.[0]
        if (!literal) this.invalid()
        this.offset += literal.length
        value = decimal(literal)
      }
      while (this.take('%')) value = fraction(value.numerator, value.denominator * 100n)
      return value
    } finally { this.depth-- }
  }
}

function instant(input: string): number {
  if (typeof input !== 'string' || !/^\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2}))?$/.test(input)) {
    throw new Error('Use YYYY-MM-DD or an ISO timestamp with seconds and an explicit Z/offset; local times are ambiguous.')
  }
  const day = input.slice(0, 10)
  const dayMs = Date.parse(`${day}T00:00:00.000Z`)
  if (!Number.isFinite(dayMs) || new Date(dayMs).toISOString().slice(0, 10) !== day) throw new Error('Invalid calendar date.')
  if (input.length > 10 && (Number(input.slice(11, 13)) > 23 || Number(input.slice(14, 16)) > 59 || Number(input.slice(17, 19)) > 59)) {
    throw new Error('Invalid clock time.')
  }
  const timestamp = input.length === 10 ? dayMs : Date.parse(input)
  if (!Number.isSafeInteger(timestamp)) throw new Error('Invalid timestamp or UTC offset.')
  return timestamp
}

function currencyLabel(value: string, currency: string, locale: 'de-DE' | 'en-US', places: number): string {
  if (!/^[A-Z]{3}$/.test(currency)) throw new Error('currency must be an uppercase three-letter currency code, for example EUR.')
  const negative = value.startsWith('-')
  const [integer, fractional = ''] = (negative ? value.slice(1) : value).split('.')
  const grouped = integer.replace(/\B(?=(\d{3})+(?!\d))/g, locale === 'de-DE' ? '.' : ',')
  // Intl supplies only the label/layout. Amount digits never pass through binary floating point.
  return new Intl.NumberFormat(locale, { style: 'currency', currency,
    minimumFractionDigits: places, maximumFractionDigits: places }).formatToParts(negative ? -0 : 0)
    .map(part => part.type === 'integer' ? grouped : part.type === 'fraction' ? fractional : part.value).join('')
}

export function calculateCanonicalAgentValue(payload: CalculatorPayload): Record<string, unknown> {
  const places = decimalPlaces(payload.decimal_places)
  let value: Rational, calculation: string, unit: string | undefined
  if (payload.operation === 'arithmetic') {
    if (typeof payload.expression !== 'string') throw new Error('expression must be text with exact decimal numbers.')
    value = new Expression(payload.expression).parse()
    calculation = payload.expression
  } else if (payload.operation === 'date_difference') {
    const divisors = { milliseconds: 1n, seconds: 1000n, minutes: 60000n, hours: 3600000n, days: 86400000n }
    unit = payload.unit ?? 'days'
    if (!Object.hasOwn(divisors, unit)) throw new Error('unit must be milliseconds, seconds, minutes, hours, or days.')
    value = fraction(BigInt(instant(payload.end)) - BigInt(instant(payload.start)), divisors[unit as keyof typeof divisors])
    calculation = `${payload.end} - ${payload.start}`
  } else throw new Error('operation must be arithmetic or date_difference.')
  const exact = exactDecimal(value)
  const result = rounded(value, places)
  const currency = payload.operation === 'arithmetic' ? payload.currency : undefined
  const locale = payload.operation === 'arithmetic' ? payload.locale ?? 'de-DE' : 'de-DE'
  if (locale !== 'de-DE' && locale !== 'en-US') throw new Error('locale must be de-DE or en-US.')
  return { operation: payload.operation, calculation, ...(unit ? { unit, duration_basis: 'elapsed_time; date-only values use UTC midnight' } : {}),
    ...(exact === null ? { exact_fraction: `${value.numerator}/${value.denominator}` } : { exact_decimal: exact }),
    rounded: result, decimal_places: places, rounding: 'half-up; ties away from zero',
    ...(currency ? { formatted: currencyLabel(result, currency, locale, places) } : {}) }
}

/** Pure calculation: no database, provider, network, or business effects. */
export async function executeCanonicalAgentCalculatorTool(ctx: CanonicalAgentExecutorContext): Promise<string | null> {
  if (ctx.input.toolName !== 'calculate') return null
  try { return JSON.stringify(calculateCanonicalAgentValue(ctx.parsed.data as CalculatorPayload)) }
  catch (error) { return validationError(error instanceof Error ? error.message : 'Invalid calculation.') }
}
