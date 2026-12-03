import { lstat, mkdir, readFile, readdir, rename, unlink, writeFile } from 'node:fs/promises'
import { createHash, randomUUID } from 'node:crypto'
import path from 'node:path'
import { isDeepStrictEqual } from 'node:util'

const INLINE_BYTES = 8 * 1024 * 1024
const CHUNK_NAME = /^[a-f0-9]{64}\.json$/
const TEMP_CHUNK_NAME = /^[a-f0-9]{64}\.json(?:\.[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})?\.tmp$/
const hash = text => createHash('sha256').update(text).digest('hex')
const requiredData = ['plans', 'decisions', 'requestUsage']
const optionalData = ['pendingArchive', 'pendingDeliveryAnchors']
const sessionData = [...requiredData, ...optionalData]

export async function atomicReplace(target, content) {
  const temporary = target + '.' + randomUUID() + '.tmp'
  try {
    await writeFile(temporary, content, { encoding: 'utf8', flag: 'wx' })
    await rename(temporary, target)
  } finally { await unlink(temporary).catch(() => {}) }
}

/** The orchestrator serializes writes. Immutable chunks become visible only at manifest commit. */
export function createRuntimeStore(file) {
  const directory = file + '.state'
  let references = new Set()
  let sharded = false, committed = new Map()
  async function collect(retained) {
    const entries = await readdir(directory, { withFileTypes: true }).catch(() => [])
    for (const entry of entries) if (entry.isFile() && (CHUNK_NAME.test(entry.name) || TEMP_CHUNK_NAME.test(entry.name)) && !retained.has(entry.name)) {
      await unlink(path.join(directory, entry.name)).catch(() => {})
    }
  }
  return {
    async read() {
      const manifest = JSON.parse(await readFile(file, 'utf8'))
      if (manifest.version !== 2) return manifest
      if (!Array.isArray(manifest.sessions) || new Set(manifest.sessions.map(item => item.sessionId)).size !== manifest.sessions.length) throw new Error('任务清单格式无效')
      const state = { version: 1, plans: [], decisions: [], requestUsage: [] }, loaded = new Set(), chunks = new Map()
      for (const item of manifest.sessions) {
        if (typeof item.sessionId !== 'string' || !CHUNK_NAME.test(item.file ?? '')) throw new Error('任务数据分片路径无效')
        let text
        try { text = await readFile(path.join(directory, item.file), 'utf8') }
        catch (error) { throw new Error('任务数据分片无法读取，原清单已保留：' + error.message, { cause: error }) }
        if (hash(text) + '.json' !== item.file) throw new Error('任务数据分片校验失败，原文件已保留')
        const chunk = JSON.parse(text)
        if (chunk.sessionId !== item.sessionId) throw new Error('任务数据分片会话不匹配')
        for (const key of sessionData) {
          if (optionalData.includes(key) && chunk[key] === undefined) continue
          if (!Array.isArray(chunk[key]) || chunk[key].some(entry => entry.sessionId !== item.sessionId)) throw new Error('任务数据分片内容无效')
          const entries = state[key] ??= []
          entries.push(...chunk[key])
        }
        chunks.set(item.sessionId, { name: item.file, chunk: structuredClone(chunk) })
        loaded.add(item.file)
      }
      references = loaded
      sharded = true; committed = chunks
      return state
    },
    async write(state) {
      const content = sharded ? null : JSON.stringify(state)
      if (content !== null && Buffer.byteLength(content) <= INLINE_BYTES) {
        await mkdir(path.dirname(file), { recursive: true })
        await atomicReplace(file, content)
        await collect(references)
        return
      }
      const sessions = new Map()
      for (const key of sessionData) for (const entry of state[key] ?? []) {
        let chunk = sessions.get(entry.sessionId)
        if (!chunk) {
          chunk = { sessionId: entry.sessionId, plans: [], decisions: [], requestUsage: [] }
          sessions.set(entry.sessionId, chunk)
        }
        const entries = chunk[key] ??= []
        entries.push(entry)
      }
      const manifest = { version: 2, sessions: [] }, next = new Set()
      const created = new Set(), chunks = new Map(), changes = new Map()
      for (const [sessionId, chunk] of sessions) {
        const previous = committed.get(sessionId)
        if (previous && isDeepStrictEqual(previous.chunk, chunk)) chunks.set(sessionId, previous)
        else {
          const text = JSON.stringify(chunk), name = hash(text) + '.json'
          chunks.set(sessionId, { name, chunk: structuredClone(chunk) })
          if (!references.has(name)) changes.set(name, text)
        }
        const { name } = chunks.get(sessionId)
        manifest.sessions.push({ sessionId, file: name }); next.add(name)
      }
      await mkdir(directory, { recursive: true })
      try {
        for (const [name, text] of changes) {
          const target = path.join(directory, name)
          const existed = await lstat(target).then(() => true, error => { if (error.code === 'ENOENT') return false; throw error })
          await atomicReplace(target, text)
          if (!existed) created.add(name)
        }
        await atomicReplace(file, JSON.stringify(manifest))
      } catch (error) {
        for (const name of created) await unlink(path.join(directory, name)).catch(() => {})
        throw error
      }
      references = next
      sharded = true; committed = chunks
      // Includes debris from a failed writer or reload; committed references remain protected.
      await collect(references)
    },
  }
}
