/**
 * Lossless JSON + binary payload codec shared by the Node Core Host and
 * the browser-side Preload Bridge so Uint8Array / Buffer / ArrayBuffer
 * payloads (docx/xlsx/pptx/pdf bytes, images) round-trip byte-for-byte.
 */

const BIN_TAG = '__goffice_bin__'
const ERR_TAG = '__goffice_err__'

export function encodePayload(value) {
  if (value === null || value === undefined) return value
  const t = typeof value
  if (t === 'string' || t === 'number' || t === 'boolean') return value
  if (t === 'bigint') return Number(value)
  if (t === 'function' || t === 'symbol') return undefined

  if (Buffer.isBuffer(value)) {
    return { [BIN_TAG]: 'buffer', b64: value.toString('base64') }
  }
  if (value instanceof Uint8Array) {
    return {
      [BIN_TAG]: 'u8',
      b64: Buffer.from(value.buffer, value.byteOffset, value.byteLength).toString('base64'),
    }
  }
  if (ArrayBuffer.isView(value)) {
    return {
      [BIN_TAG]: 'u8',
      b64: Buffer.from(value.buffer, value.byteOffset, value.byteLength).toString('base64'),
    }
  }
  if (value instanceof ArrayBuffer) {
    return { [BIN_TAG]: 'ab', b64: Buffer.from(value).toString('base64') }
  }
  if (value instanceof Error) {
    return { [ERR_TAG]: true, name: value.name, message: value.message, stack: value.stack }
  }
  if (value instanceof Date) {
    return value.toISOString()
  }
  if (Array.isArray(value)) {
    return value.map((item) => encodePayload(item))
  }
  if (value instanceof Map) {
    const out = {}
    for (const [k, v] of value.entries()) out[String(k)] = encodePayload(v)
    return out
  }
  if (value instanceof Set) {
    return Array.from(value, (v) => encodePayload(v))
  }
  const out = {}
  for (const [k, v] of Object.entries(value)) {
    const encoded = encodePayload(v)
    if (encoded !== undefined) out[k] = encoded
  }
  return out
}

export function decodePayload(value) {
  if (value === null || value === undefined || typeof value !== 'object') return value
  if (Array.isArray(value)) return value.map((item) => decodePayload(item))
  if (typeof value[BIN_TAG] === 'string' && typeof value.b64 === 'string') {
    const buf = Buffer.from(value.b64, 'base64')
    if (value[BIN_TAG] === 'ab') {
      return buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength)
    }
    return buf
  }
  if (value[ERR_TAG]) {
    const err = new Error(String(value.message ?? 'Error'))
    if (value.name) err.name = String(value.name)
    return err
  }
  const out = {}
  for (const [k, v] of Object.entries(value)) {
    out[k] = decodePayload(v)
  }
  return out
}
