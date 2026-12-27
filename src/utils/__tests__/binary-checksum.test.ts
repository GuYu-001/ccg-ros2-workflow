import { createServer } from 'node:http'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { once } from 'node:events'
import { expect, it, vi } from 'vitest'
import { parseSha256Sums, sha256File, verifyDownload } from '../binary-checksum'

// Exercise the fetch fallback offline.
vi.mock('node:child_process', () => ({
  execFile: vi.fn((_file, _args, _options, cb) => cb(new Error('no curl'))),
}))

it('accepts sha256sum text and binary formats without accepting duplicate entries', () => {
  const hash = 'a'.repeat(64)
  const text = `${hash.toUpperCase()}  foo\r\n${hash} *bar\n`
  expect([...parseSha256Sums(text)]).toEqual([['foo', hash], ['bar', hash]])
  expect(() => parseSha256Sums(text + text)).toThrow('Duplicate')
})

it('requires a bounded manifest with the right asset and content before execution', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'ccg-sums-'))
  let manifest = ''
  const server = createServer((req, res) => {
    if (!manifest || req.url !== '/SHA256SUMS') res.writeHead(404)
    res.end(manifest)
  })
  try {
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    const addr = server.address()
    if (!addr || typeof addr === 'string') throw new Error('Unexpected address')
    const path = join(dir, 'staged')
    await writeFile(path, 'test')
    const run = () => verifyDownload(`http://127.0.0.1:${addr.port}`, 'asset', path)
    const hash = await sha256File(path)
    await expect(run()).rejects.toThrow('Missing')
    manifest = `${hash}  other\n`
    await expect(run()).rejects.toThrow('Missing')
    manifest = `${hash}  asset\n`
    await expect(run()).resolves.toBeUndefined()
    await writeFile(path, 'changed')
    await expect(run()).rejects.toThrow('mismatch')
    manifest += 'x'.repeat(65536)
    await expect(run()).rejects.toThrow('Missing')
  }
  finally {
    server.close()
    await rm(dir, { force: true, recursive: true })
  }
})
