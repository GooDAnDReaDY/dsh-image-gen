// lib/json-store.js — shared DSH_HOME-aware path resolution and locked atomic array JSON store (#653).
import path from 'node:path'
import os from 'node:os'
import { chmodSync, mkdirSync, readFileSync } from 'node:fs'
import { withFileLock, writeFileAtomic } from '@deepseek-ai/dsh-atomic-write'

/** Resolve a plugin JSON store path honoring custom path, env override and DSH_HOME. */
export function resolveDshDataPath(filename, { customPath = null, envName = '' } = {}) {
  if (typeof customPath === 'string' && customPath.trim()) return customPath
  if (envName && typeof process.env[envName] === 'string' && process.env[envName].trim()) return process.env[envName]
  const base = process.env.DSH_HOME || path.join(os.homedir(), '.dsh')
  return path.join(base, 'dsh-image-gen', filename)
}

export function readJsonArraySync(filePath) {
  try {
    const parsed = JSON.parse(readFileSync(filePath, 'utf8'))
    return Array.isArray(parsed) ? parsed : []
  } catch (_err) {
    return []
  }
}

/**
 * Read-modify-write a JSON array under an in-process + cross-process file lock
 * and an atomic 0600 write. Writes only when the array actually changed.
 */
export async function withJsonArrayLock(filePath, operation, options = { waitMs: 5000 }) {
  const dir = path.dirname(filePath)
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    try { chmodSync(dir, 0o700) } catch (_err) { if (_err) { /* best-effort */ } /* non-fatal permission repair */ }
  } catch (_err) { if (_err) { /* best-effort */ } /* non-fatal mkdir */ }
  return await withFileLock(filePath, async () => {
    const current = readJsonArraySync(filePath)
    const before = JSON.stringify(current)
    const result = await operation(current)
    if (JSON.stringify(current) !== before) {
      await writeFileAtomic(filePath, JSON.stringify(current, null, 2), {
        mode: 0o600,
        dirMode: 0o700,
      })
    }
    return result
  }, options)
}
