// This is an interpreter for a deliberately small language, not a JavaScript VM.
type Node = { k: string; [key: string]: any }
const forbidden = new Set(['__proto__', 'prototype', 'constructor'])
export async function interpret(
  source: string,
  host: Record<string, (...args: any[]) => unknown>,
  bindings: Record<string, unknown> = {}
): Promise<unknown> {
  if (source.length > 16000) throw new Error('Program exceeds 16000 characters')
  const tokens: string[] = []
  const pattern =
    /\s+|\/\/[^\n]*|(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*')|(?:\d+(?:\.\d+)?)|(?:[A-Za-z_$][\w$]*)|(?:===|!==|==|!=|<=|>=|&&|\|\||[+*/%-]=)|./gy
  let match: RegExpExecArray | null
  while ((match = pattern.exec(source))) if (!/^\s|^\/\//.test(match[0])) tokens.push(match[0])
  if (tokens.length > 2000) throw new Error('Program has too many tokens')
  let pos = 0
  let nodes = 0
  let parseDepth = 0
  const peek = () => tokens[pos]
  const take = (s?: string) => {
    const t = tokens[pos++]
    if (!t || (s && t !== s)) throw new Error(`Expected ${s || 'token'} at token ${pos}`)
    return t
  }
  const node = (k: string, fields: Record<string, unknown> = {}): Node => {
    if (++nodes > 2000) throw new Error('Program is too complex')
    return { k, ...fields }
  }
  const prec: Record<string, number> = {
    '||': 1,
    '&&': 2,
    '==': 3,
    '===': 3,
    '!=': 3,
    '!==': 3,
    '<': 4,
    '>': 4,
    '<=': 4,
    '>=': 4,
    '+': 5,
    '-': 5,
    '*': 6,
    '/': 6,
    '%': 6,
  }
  function expr(min = 0): Node {
    if (++parseDepth > 80) throw new Error('Expression nesting limit')
    try {
      let left: Node
      const t = take()
      if (t === '!' || t === '-') left = node('unary', { op: t, value: expr(7) })
      else if (t === '(') {
        left = expr()
        take(')')
      } else if (t === '[') {
        const values: Node[] = []
        while (peek() !== ']') {
          values.push(expr())
          if (peek() !== ',') break
          take(',')
        }
        take(']')
        left = node('array', { values })
      } else if (t === '{') {
        const entries: [string, Node][] = []
        while (peek() !== '}') {
          const raw = take()
          const key = /^['"]/.test(raw) ? stringValue(raw) : raw
          if (!/^[\w$ -]+$/.test(key) || forbidden.has(key)) throw new Error('Invalid object key')
          take(':')
          entries.push([key, expr()])
          if (peek() !== ',') break
          take(',')
        }
        take('}')
        left = node('object', { entries })
      } else if (/^['"]/.test(t)) left = node('literal', { value: stringValue(t) })
      else if (/^\d/.test(t)) left = node('literal', { value: Number(t) })
      else if (t === 'true' || t === 'false') left = node('literal', { value: t === 'true' })
      else if (t === 'null' || t === 'undefined') left = node('literal', { value: null })
      else if (/^[A-Za-z_$][\w$]*$/.test(t)) left = node('name', { name: t })
      else throw new Error(`Unexpected token ${t}`)
      while (true) {
        if (peek() === '.') {
          take()
          const key = take()
          if (!/^[A-Za-z_$][\w$]*$/.test(key) || forbidden.has(key))
            throw new Error('Invalid property')
          left = node('get', { object: left, key: node('literal', { value: key }) })
        } else if (peek() === '[') {
          take()
          const key = expr()
          take(']')
          left = node('get', { object: left, key })
        } else if (peek() === '(') {
          if (left.k !== 'name') throw new Error('Only named host functions may be called')
          take()
          const args: Node[] = []
          while (peek() !== ')') {
            args.push(expr())
            if (peek() !== ',') break
            take(',')
          }
          take(')')
          left = node('call', { name: left.name, args })
        } else {
          const op = peek()
          const p = prec[op]
          if (!p || p < min) break
          take()
          left = node('binary', { op, left, right: expr(p + 1) })
        }
      }
      if (min === 0 && peek() === '?') {
        take('?')
        const yes = expr()
        take(':')
        left = node('conditional', { test: left, yes, no: expr() })
      }
      return left
    } finally {
      parseDepth--
    }
  }
  let blockDepth = 0
  function block(): Node[] {
    if (++blockDepth > 40) throw new Error('Block nesting limit')
    try {
      take('{')
      const result: Node[] = []
      while (peek() !== '}') {
        if (!peek()) throw new Error('Unclosed block')
        result.push(statement())
      }
      take('}')
      return result
    } finally {
      blockDepth--
    }
  }
  function statement(elseIfDepth = 0): Node {
    const t = peek()
    if (t === 'const' || t === 'let') {
      take()
      const name = take()
      if (!/^[A-Za-z_$][\w$]*$/.test(name)) throw new Error('Invalid variable')
      take('=')
      const value = expr()
      if (peek() === ';') take()
      return node('let', { name, value })
    }
    if (t === 'break' || t === 'continue') {
      take()
      if (peek() === ';') take()
      return node(t)
    }
    if (t === 'return') {
      take()
      const value = expr()
      if (peek() === ';') take()
      return node('return', { value })
    }
    if (t === 'if') {
      take()
      take('(')
      const test = expr()
      take(')')
      const yes = block()
      let no: Node[] = []
      if (peek() === 'else') {
        take('else')
        if (peek() === 'if') {
          if (elseIfDepth >= 40) throw new Error('Conditional chain limit')
          no = [statement(elseIfDepth + 1)]
        } else {
          no = block()
        }
      }
      return node('if', { test, yes, no })
    }
    if (t === 'for') {
      take()
      take('(')
      if (take() !== 'const') throw new Error('for requires const')
      const name = take()
      take('of')
      const value = expr()
      take(')')
      return node('for', { name, value, body: block() })
    }
    if (/^[A-Za-z_$][\w$]*$/.test(t || '') && /^[+*/%-]?=$/.test(tokens[pos + 1] ?? '')) {
      const name = take()
      const op = take()
      const right = expr()
      const value =
        op === '='
          ? right
          : node('binary', {
              op: op[0],
              left: node('name', { name }),
              right,
            })
      if (peek() === ';') take()
      return node('assign', { name, value })
    }
    const value = expr()
    if (value.k === 'get' && peek() === '=') {
      take('=')
      const assigned = expr()
      if (peek() === ';') take()
      return node('assign_property', { target: value.object, key: value.key, value: assigned })
    }
    if (peek() === ';') take()
    return node('expr', { value })
  }
  const program: Node[] = []
  while (peek()) program.push(statement())
  let steps = 0
  const env: Record<string, any> = Object.create(null)
  for (const key of ['state', 'judgment'])
    if (Object.hasOwn(bindings, key)) env[key] = clone(bindings[key])
  const tick = () => {
    if (++steps > 10000) throw new Error('Program step limit exceeded')
  }
  async function evaluateList(nodes: Node[]) {
    const values: unknown[] = []
    for (const expression of nodes) values.push(await evaluate(expression))
    return values
  }
  async function evaluate(n: Node): Promise<any> {
    const value = await evaluateRaw(n)
    checkValue(value, tick)
    return value
  }
  async function evaluateRaw(n: Node): Promise<any> {
    tick()
    switch (n.k) {
      case 'literal':
        return n.value
      case 'name':
        if (!Object.hasOwn(env, n.name)) throw new Error(`Unknown variable ${n.name}`)
        return env[n.name]
      case 'array':
        return evaluateList(n.values)
      case 'object': {
        const o: Record<string, unknown> = Object.create(null)
        for (const [key, value] of n.entries) o[key] = await evaluate(value)
        return o
      }
      case 'get': {
        const o = await evaluate(n.object)
        const key = await evaluate(n.key)
        if (
          (typeof key !== 'string' && typeof key !== 'number') ||
          forbidden.has(String(key)) ||
          o === null ||
          typeof o !== 'object'
        )
          throw new Error('Invalid property access')
        if (Array.isArray(o) && key === 'length') return o.length
        return Object.hasOwn(o, key) ? o[key] : null
      }
      case 'unary': {
        const v = await evaluate(n.value)
        if (n.op === '!') return !v
        if (typeof v !== 'number' || !Number.isFinite(v))
          throw new Error('Unary minus requires a finite number')
        return -v
      }
      case 'conditional':
        return (await evaluate(n.test)) ? evaluate(n.yes) : evaluate(n.no)
      case 'binary': {
        const a = await evaluate(n.left)
        if (n.op === '&&') return a && evaluate(n.right)
        if (n.op === '||') return a || evaluate(n.right)
        const b = await evaluate(n.right)
        switch (n.op) {
          case '===':
          case '==':
            return a === b
          case '!==':
          case '!=':
            return a !== b
          case '<':
            return a < b
          case '>':
            return a > b
          case '<=':
            return a <= b
          case '>=':
            return a >= b
          case '+': {
            if (typeof a === 'string' && typeof b === 'string') {
              if (a.length + b.length > 100000) throw new Error('String size limit')
              return a + b
            }
            return arithmetic(a, b, n.op)
          }
          case '-':
          case '*':
          case '/':
          case '%':
            return arithmetic(a, b, n.op)
        }
        throw new Error('Invalid operator')
      }
      case 'call':
        if (!Object.hasOwn(host, n.name)) throw new Error(`Unknown function ${n.name}`)
        return clone(await host[n.name](...(await evaluateList(n.args))))
      default:
        throw new Error('Invalid expression')
    }
  }
  type Flow = { kind: 'normal' | 'return' | 'break' | 'continue'; value: unknown }
  async function run(body: Node[]): Promise<Flow> {
    const declared: string[] = []
    try {
      for (const n of body) {
        tick()
        if (n.k === 'let') {
          if (Object.hasOwn(env, n.name)) throw new Error(`Duplicate variable ${n.name}`)
          env[n.name] = await evaluate(n.value)
          declared.push(n.name)
        } else if (n.k === 'assign') {
          if (!Object.hasOwn(env, n.name)) throw new Error(`Unknown variable ${n.name}`)
          env[n.name] = await evaluate(n.value)
        } else if (n.k === 'assign_property') {
          const target = await evaluate(n.target)
          const key = await evaluate(n.key)
          if (Array.isArray(target)) {
            if (!Number.isSafeInteger(key) || key < 0 || key > target.length || key >= 10000)
              throw new Error(
                'Array assignment requires a valid existing index or the next contiguous index.'
              )
          } else if (
            !target ||
            typeof target !== 'object' ||
            typeof key !== 'string' ||
            !/^[\w$ -]+$/.test(key) ||
            forbidden.has(key)
          ) {
            throw new Error('Object assignment requires a safe JSON property name.')
          }
          target[key] = clone(await evaluate(n.value))
          checkValue(target, tick)
        } else if (n.k === 'return') return { kind: 'return', value: await evaluate(n.value) }
        else if (n.k === 'break' || n.k === 'continue') return { kind: n.k, value: null }
        else if (n.k === 'expr') await evaluate(n.value)
        else if (n.k === 'if') {
          const r = await run((await evaluate(n.test)) ? n.yes : n.no)
          if (r.kind !== 'normal') return r
        } else if (n.k === 'for') {
          const values = await evaluate(n.value)
          if (!Array.isArray(values) || values.length > 100)
            throw new Error('for-of requires an array of at most 100 items')
          const had = Object.hasOwn(env, n.name)
          const old = env[n.name]
          try {
            for (const value of values) {
              env[n.name] = value
              const result = await run(n.body)
              if (result.kind === 'return') return result
              if (result.kind === 'break') break
            }
          } finally {
            if (had) env[n.name] = old
            else delete env[n.name]
          }
        }
      }
      return { kind: 'normal', value: null }
    } finally {
      for (const name of declared) delete env[name]
    }
  }
  const result = await run(program)
  if (result.kind === 'break' || result.kind === 'continue')
    throw new Error(`${result.kind} requires a for-of loop`)
  return clone(result.value)
}
function stringValue(raw: string): string {
  if (raw[0] === '"') return JSON.parse(raw)
  const body = raw.slice(1, -1)
  return body.replace(
    /\\(['\\nrt])/g,
    (_m, c: string) => ({ n: '\n', r: '\r', t: '\t', "'": "'", '\\': '\\' })[c] || c
  )
}
function arithmetic(a: unknown, b: unknown, op: string): number {
  if (typeof a !== 'number' || typeof b !== 'number' || !Number.isFinite(a) || !Number.isFinite(b))
    throw new Error('Arithmetic requires finite numbers')
  const result =
    op === '+' ? a + b : op === '-' ? a - b : op === '*' ? a * b : op === '/' ? a / b : a % b
  if (!Number.isFinite(result)) throw new Error('Arithmetic result must be finite')
  return result
}
function checkValue(value: unknown, charge: () => void = () => {}): void {
  const pending: Array<{ v: unknown; depth: number }> = [{ v: value, depth: 0 }]
  let count = 0
  let chars = 0
  while (pending.length) {
    const { v, depth } = pending.pop()!
    charge()
    if (++count > 10000 || depth > 50) throw new Error('Value complexity limit')
    if (typeof v === 'string') {
      chars += v.length
      if (chars > 100000) throw new Error('Value size limit')
    } else if (typeof v === 'number') {
      if (!Number.isFinite(v)) throw new Error('Non-finite number')
    } else if (v !== null && typeof v === 'object') {
      if (
        !Array.isArray(v) &&
        Object.getPrototypeOf(v) !== null &&
        Object.getPrototypeOf(v) !== Object.prototype
      )
        throw new Error('Invalid value')
      for (const [key, child] of Object.entries(v)) {
        chars += key.length
        if (chars > 100000 || pending.length >= 10000) throw new Error('Value size limit')
        pending.push({ v: child, depth: depth + 1 })
      }
    } else if (v !== null && typeof v !== 'boolean') throw new Error('Invalid value')
  }
}
function clone(value: any): any {
  if (value === undefined) return null
  checkValue(value)
  const json = JSON.stringify(value)
  if (json === undefined || json.length > 100000)
    throw new Error('Value exceeds limit or is not JSON')
  return JSON.parse(json)
}
