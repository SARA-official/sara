/** Decoding for plain-text files that are not valid UTF-8 (Excel and bank exports). */
export type NonUtf8Encoding = 'utf-16le' | 'utf-16be' | 'windows-1252'

/** Windows-1252 bytes 0x80..0x9F. Zero marks the five bytes the code page leaves undefined. */
const WINDOWS_1252_HIGH = [
  0x20ac, 0, 0x201a, 0x0192, 0x201e, 0x2026, 0x2020, 0x2021, 0x02c6, 0x2030, 0x0160, 0x2039, 0x0152, 0, 0x017d, 0,
  0, 0x2018, 0x2019, 0x201c, 0x201d, 0x2022, 0x2013, 0x2014, 0x02dc, 0x2122, 0x0161, 0x203a, 0x0153, 0, 0x017e, 0x0178,
]

function isTextControl(code: number): boolean {
  return code === 9 || code === 10 || code === 12 || code === 13
}

/**
 * The same question for a file that arrives in pieces: could decodeNonUtf8 read it as text? Keeps
 * no bytes. UTF-16 is additionally refused for control characters and unpaired surrogates, because
 * almost any binary content "decodes" as UTF-16.
 */
export function createNonUtf8TextCheck() {
  let head = Buffer.alloc(0)
  let encoding: NonUtf8Encoding | null = null
  let valid = true
  let carry = Buffer.alloc(0)
  let highSurrogate = false
  const consume = (chunk: Buffer) => {
    if (!valid) return
    if (encoding === 'windows-1252') {
      for (const byte of chunk) {
        if ((byte < 0x20 && !isTextControl(byte)) ||
            (byte >= 0x80 && byte <= 0x9f && WINDOWS_1252_HIGH[byte - 0x80] === 0)) { valid = false; return }
      }
      return
    }
    const bytes = carry.length ? Buffer.concat([carry, chunk]) : chunk
    const even = bytes.length - (bytes.length % 2)
    carry = Buffer.from(bytes.subarray(even))
    for (let at = 0; at < even; at += 2) {
      const code = encoding === 'utf-16le' ? bytes.readUInt16LE(at) : bytes.readUInt16BE(at)
      const low = code >= 0xdc00 && code <= 0xdfff
      if (low !== highSurrogate || (code < 0x20 && !isTextControl(code))) { valid = false; return }
      highSurrogate = code >= 0xd800 && code <= 0xdbff
    }
  }
  const start = () => {
    encoding = head[0] === 0xff && head[1] === 0xfe ? 'utf-16le'
      : head[0] === 0xfe && head[1] === 0xff ? 'utf-16be' : 'windows-1252'
    consume(head)
  }
  return {
    update(chunk: Buffer) {
      if (encoding) return consume(chunk)
      head = Buffer.concat([head, chunk])
      if (head.length >= 2) start()
    },
    finish(): NonUtf8Encoding | null {
      if (!encoding) start()
      return valid && !carry.length && !highSurrogate ? encoding : null
    },
  }
}

/**
 * UTF-16 is recognised by its byte order mark only. Everything else is read as Windows-1252, but
 * only when it is certainly text: no control bytes besides tab, line breaks and form feed, and
 * no byte the code page leaves undefined. Returns null otherwise.
 * Node's own 'windows-1252' TextDecoder is not used: several releases decode it as Latin-1.
 */
export function decodeNonUtf8(bytes: Buffer): { text: string; encoding: NonUtf8Encoding } | null {
  const encoding = bytes[0] === 0xff && bytes[1] === 0xfe ? 'utf-16le'
    : bytes[0] === 0xfe && bytes[1] === 0xff ? 'utf-16be' : null
  if (encoding) {
    if (bytes.length % 2 !== 0) return null
    try {
      const littleEndian = encoding === 'utf-16le' ? bytes : Buffer.from(bytes).swap16()
      return { text: new TextDecoder('utf-16le', { fatal: true }).decode(littleEndian), encoding }
    } catch {
      return null
    }
  }
  for (const byte of bytes) {
    if (byte < 0x20 && byte !== 9 && byte !== 10 && byte !== 12 && byte !== 13) return null
    if (byte >= 0x80 && byte <= 0x9f && WINDOWS_1252_HIGH[byte - 0x80] === 0) return null
  }
  const text = bytes.toString('latin1')
    .replace(/[\x80-\x9f]/g, (character) => String.fromCharCode(WINDOWS_1252_HIGH[character.charCodeAt(0) - 0x80]))
  return { text, encoding: 'windows-1252' }
}
