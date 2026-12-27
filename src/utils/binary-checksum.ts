import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
/** Checksum manifest published next to the binaries, in `sha256sum` format. */
export const CHECKSUM_FILE = 'SHA256SUMS'

/** The manifest lists six binaries; anything far larger is not a manifest. */
const MAX_SUMS_BYTES = 64 * 1024
const SUMS_TIMEOUT_MS = 20_000

/** Parse `sha256sum` output (`<hex>  <name>` or `<hex> *<name>`) into name → lowercase hex. */
export function parseSha256Sums(text: string): Map<string, string> {
  const sums = new Map<string, string>()
  for (const line of text.split(/\r?\n/)) {
    const match = /^([0-9a-f]{64}) [ *](\S.*)$/i.exec(line.trim())
    if (!match) continue
    if (sums.has(match[2])) throw new Error(`Duplicate entry for ${match[2]} in ${CHECKSUM_FILE}`)
    sums.set(match[2], match[1].toLowerCase())
  }
  return sums
}

/** Streaming SHA-256 of a file, lowercase hex. */
export function sha256File(path: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const hash = createHash('sha256')
    createReadStream(path)
      .on('error', reject)
      .on('data', chunk => hash.update(chunk))
      .on('end', () => resolve(hash.digest('hex')))
  })
}

function curlText(url: string, timeoutMs: number): Promise<string | null> {
  // execFile with an argv array: nothing passes through a shell.
  const args = ['-fsSL', '--max-time', String(Math.ceil(timeoutMs / 1000)), '--max-filesize', String(MAX_SUMS_BYTES), url]
  return new Promise((resolve) => {
    execFile('curl', args, { encoding: 'utf8', timeout: timeoutMs + 5000, maxBuffer: MAX_SUMS_BYTES * 2, windowsHide: true }, (error, stdout) => {
      resolve(error ? null : String(stdout))
    })
  })
}

async function fetchTextDirect(url: string, timeoutMs: number): Promise<string | null> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    const response = await fetch(url, { redirect: 'follow', signal: controller.signal })
    if (!response.ok || !response.body) return null
    const chunks: Uint8Array[] = []
    let size = 0
    for await (const chunk of response.body) {
      size += chunk.byteLength
      if (size > MAX_SUMS_BYTES) return null
      chunks.push(chunk)
    }
    return Buffer.concat(chunks).toString('utf8')
  }
  catch {
    return null
  }
  finally {
    clearTimeout(timer)
  }
}

/**
 * Fetch a small text file. curl first (honours HTTPS_PROXY / ALL_PROXY, like the
 * binary download), then Node fetch. Returns null on any failure.
 */
export async function fetchSmallText(url: string, timeoutMs = SUMS_TIMEOUT_MS): Promise<string | null> {
  return (await curlText(url, timeoutMs)) ?? fetchTextDirect(url, timeoutMs)
}

/** The fork has one preset origin. Never execute a download without a matching entry. */
export async function verifyDownload(release: string, name: string, file: string): Promise<void> {
  const sums = await fetchSmallText(`${release}/${CHECKSUM_FILE}`)
  const expected = sums && parseSha256Sums(sums).get(name)
  if (!expected) throw new Error(`Missing ${CHECKSUM_FILE} or missing entry for ${name}`)
  if (await sha256File(file) !== expected) throw new Error(`SHA-256 mismatch for ${name}`)
}
