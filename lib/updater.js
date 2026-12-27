import { getRouteRejectionStatus, getRouteWriteRejectionStatus, getConnection, hasDesktopSessionCookie } from './security.js'
import { spawn } from 'node:child_process'
import { existsSync, readFileSync, unlinkSync, statSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, dirname, isAbsolute, resolve } from 'node:path'
import { isLoopbackAddress, isPrivateLanAddress, extractHostName } from './security.js'

/**
 * Host-side one-click updater for @goodandready/dsh-image-gen.
 * Implements the unified DSH plugin updater specification.
 */


export function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (err) {
    return err?.code === 'EPERM'
  }
}

export function checkAndCleanProfileLock(profileDir) {
  if (!profileDir) return { locked: false }
  const lockPath = resolve(profileDir, 'package.json.lock')
  if (!existsSync(lockPath)) return { locked: false }
  let pid = null
  try {
    const raw = readFileSync(lockPath, 'utf8').trim()
    try {
      const parsed = JSON.parse(raw)
      pid = parsed?.pid ?? Number(raw)
    } catch (_e) {
      pid = parseInt(raw, 10)
    }
  } catch (_err) { if (_err) { /* best-effort */ }
    /* lock unreadable */
  }

  if (Number.isInteger(pid) && pid > 0) {
    if (isPidAlive(pid)) {
      return { locked: true, pid }
    }
    // Stale lock: PID is not running
    try {
      unlinkSync(lockPath)
    } catch (_err) { if (_err) { /* best-effort */ }
      /* non-fatal */
    }
    return { locked: false, staleCleaned: true, pid }
  }

  // Lockfile without valid PID: check age (> 10 min)
  try {
    const stat = statSync(lockPath)
    if (Date.now() - stat.mtimeMs > 10 * 60_000) {
      unlinkSync(lockPath)
      return { locked: false, staleCleaned: true }
    }
    return { locked: true, pid: null }
  } catch (_err) {
    return { locked: false }
  }
}

const UPDATE_HEADER = 'x-dsh-plugin-update'
const UPDATE_TIMEOUT_MS = 10 * 60_000
const VERSION_CACHE_MS = 5 * 60_000
let latestCache = undefined

function header(request, name) {
  const value = request?.headers?.[name]
  return Array.isArray(value) ? value[0] : value
}

export function isTrustedUpdateRequest(request) {
  if (header(request, UPDATE_HEADER) !== '1') return false
  const remote = request.socket?.remoteAddress
  if (!isLoopbackAddress(remote) && !isPrivateLanAddress(remote)) return false
  const site = header(request, 'sec-fetch-site')
  if (site !== undefined && site !== 'same-origin') return false
  const origin = header(request, 'origin')
  const host = header(request, 'host')
  if (host === undefined) return false
  if (origin === undefined) {
    const hostName = extractHostName(host)
    return hasDesktopSessionCookie(request) && (isLoopbackAddress(hostName) || isPrivateLanAddress(hostName))
  }
  try {
    const url = new URL(origin)
    const originHostName = extractHostName(url.host)
    const hostName = extractHostName(host)
    const hostIsLocal = isLoopbackAddress(hostName) || isPrivateLanAddress(hostName)
    if (!hostIsLocal) return false
    if (url.protocol === 'dsh-app:' && (url.host === 'app' || url.hostname === 'app')) {
      // #649: DSH Desktop Electron renderer origin/referer is dsh-app://app.
      const isLocal = remote ? isLoopbackAddress(remote) : isLoopbackAddress(hostName)
      return isLocal && isLoopbackAddress(hostName)
    }
    return (
      (url.protocol === 'http:' || url.protocol === 'https:') &&
      (isLoopbackAddress(originHostName) || isPrivateLanAddress(originHostName)) &&
      url.host.toLowerCase() === host.toLowerCase()
    )
  } catch (_err) {
    return false
  }
}

function validProfileName(value) {
  return (
    typeof value === 'string' &&
    value !== '' &&
    value !== '.' &&
    value !== '..' &&
    !value.includes('/') &&
    !value.includes('\\') &&
    !/[\0-\x1f\x7f]/.test(value)
  )
}

function profileNameFromArgv(argv) {
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    if (arg === '--profile' || arg === '-p') {
      const next = argv[index + 1]
      if (validProfileName(next)) return next
    }
    if (typeof arg === 'string' && arg.startsWith('--profile=')) {
      const value = arg.slice('--profile='.length)
      if (validProfileName(value)) return value
    }
  }
  return undefined
}

function findDshCliEntry() {
  const entry = process.argv[1]
  if (typeof entry !== 'string' || entry === '') return undefined
  if (!existsSync(entry)) return undefined
  for (let directory = dirname(entry); ; directory = dirname(directory)) {
    const manifestPath = resolve(directory, 'package.json')
    if (existsSync(manifestPath)) {
      try {
        const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
        const bin =
          typeof manifest.bin === 'string'
            ? manifest.bin
            : typeof manifest.bin === 'object' && manifest.bin !== null
              ? manifest.bin.dsh
              : undefined
        if (
          manifest.name === '@deepseek-ai/dsh' &&
          typeof bin === 'string' &&
          !isAbsolute(bin) &&
          resolve(directory, bin) === resolve(entry)
        ) {
          return entry
        }
      } catch (err) { if (err) { /* best-effort */ }
        // Continue searching parent directories
      }
    }
    const parent = dirname(directory)
    if (parent === directory) return undefined
  }
}

export function resolveProfileDir(env = process.env, home = homedir()) {
  const base = env.DSH_HOME || resolve(home, '.dsh')
  return resolve(env.DSH_PROFILE_DIR ?? resolve(base, 'profiles', 'web'))
}

function runtime() {
  const profileDir = resolveProfileDir()
  const selected = profileNameFromArgv(process.argv)
  const profileName = validProfileName(selected)
    ? selected
    : validProfileName(basename(profileDir))
      ? basename(profileDir)
      : 'web'
  const cliEntry = findDshCliEntry()
  return cliEntry === undefined ? { profileName, profileDir } : { profileName, profileDir, cliEntry }
}

function parseSemver(value) {
  const match = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/.exec(value)
  if (match === null) return undefined
  return {
    core: [Number(match[1]), Number(match[2]), Number(match[3])],
    prerelease: match[4]?.split('.') ?? [],
  }
}

function comparePrerelease(left, right) {
  if (left.length === 0 || right.length === 0) return left.length === right.length ? 0 : left.length === 0 ? 1 : -1
  const length = Math.max(left.length, right.length)
  for (let index = 0; index < length; index += 1) {
    const a = left[index]
    const b = right[index]
    if (a === undefined || b === undefined) return a === b ? 0 : a === undefined ? -1 : 1
    if (a === b) continue
    const aNumeric = /^\d+$/.test(a)
    const bNumeric = /^\d+$/.test(b)
    if (aNumeric && bNumeric) {
      const aNumber = BigInt(a)
      const bNumber = BigInt(b)
      if (aNumber !== bNumber) return aNumber > bNumber ? 1 : -1
      continue
    }
    if (aNumeric !== bNumeric) return aNumeric ? -1 : 1
    return a > b ? 1 : -1
  }
  return 0
}

export function isNewerVersion(currentValue, candidateValue) {
  const current = parseSemver(currentValue)
  const candidate = parseSemver(candidateValue)
  if (current === undefined || candidate === undefined) return false
  for (let index = 0; index < 3; index += 1) {
    if (candidate.core[index] !== current.core[index]) return candidate.core[index] > current.core[index]
  }
  return comparePrerelease(candidate.prerelease, current.prerelease) > 0
}

async function latestVersion(packageName, registry) {
  if (
    latestCache?.packageName === packageName &&
    latestCache.registry === registry &&
    Date.now() < latestCache.expiresAt
  ) {
    return latestCache.version
  }
  try {
    const response = await fetch(`${registry.replace(/\/$/, '')}/${encodeURIComponent(packageName)}/latest`, {
      signal: typeof AbortSignal !== 'undefined' && AbortSignal.timeout ? AbortSignal.timeout(8000) : undefined,
    })
    if (!response.ok) return undefined
    const value = await response.json()
    if (typeof value?.version !== 'string' || value.version === '') return undefined
    latestCache = { packageName, registry, version: value.version, expiresAt: Date.now() + VERSION_CACHE_MS }
    return value.version
  } catch {
    return undefined
  }
}

async function currentVersion(manifestUrl) {
  const value = JSON.parse(await readFile(manifestUrl, 'utf8'))
  if (typeof value?.version !== 'string' || value.version === '') {
    throw new Error('Cannot read current plugin version.')
  }
  return value.version
}

export async function status(options, target) {
  const current = await currentVersion(options.manifestUrl)
  const latest = await latestVersion(options.packageName, options.registry ?? 'https://registry.npmjs.org')
  return {
    packageName: options.packageName,
    currentVersion: current,
    ...(latest === undefined ? {} : { latestVersion: latest }),
    latestCheckFailed: latest === undefined,
    updateAvailable: latest !== undefined && isNewerVersion(current, latest),
    profileName: target.profileName,
    canAutoUpdate: target.cliEntry !== undefined,
  }
}

async function installExact(target, packageSpec, options) {
  if (target.cliEntry === undefined) throw new Error('Automatic update is unavailable in this runtime.')
  await new Promise((resolvePromise, reject) => {
    const child = spawn(
      process.execPath,
      [
        target.cliEntry,
        'plugin',
        '--profile',
        target.profileName,
        'add',
        packageSpec,
        `--registry=${options.registry ?? 'https://registry.npmjs.org/'}`,
      ],
      {
        cwd: target.profileDir,
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
        env: { ...process.env, NO_COLOR: '1' },
      }
    )
    let detail = ''
    child.stdout?.on('data', (chunk) => {
      detail = (detail + String(chunk)).slice(-4000)
    })
    child.stderr?.on('data', (chunk) => {
      detail = (detail + String(chunk)).slice(-4000)
    })
    const timer = setTimeout(() => {
      try {
        child.kill('SIGTERM')
        setTimeout(() => {
          try { child.kill('SIGKILL') } catch (_err) { if (_err) { /* best-effort */ } /* ignore: process may have already exited */ }
          checkAndCleanProfileLock(target.profileDir)
        }, 1500)
      } catch (_err) { if (_err) { /* best-effort */ } /* ignore: process may have already exited */ }
      reject(new Error('Update timed out; use the normal DSH update flow.'))
    }, options.timeoutMs ?? UPDATE_TIMEOUT_MS)
    child.once('error', (error) => {
      clearTimeout(timer)
      reject(error)
    })
    child.once('exit', (code) => {
      clearTimeout(timer)
      if (code === 0) resolvePromise()
      else reject(new Error(detail.trim() || `Update exited with code ${String(code)}.`))
    })
  })
}

function json(response, statusCode, value) {
  response.writeHead(statusCode, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
  })
  response.end(JSON.stringify(value))
}

export function registerPluginUpdater(ctx, options) {
  let installing = false
  if (typeof ctx?.webServer?.register !== 'function') {
    ctx?.logger?.warn?.('[dsh-image-gen] webServer service unavailable, updater skipped')
    return () => {}
  }

  return ctx.webServer.register({
    kind: 'exact',
    path: options.endpoint,
    handler: async (request, response) => {
      try {
        const target = runtime()
        if (request.method === 'GET' || request.method === 'HEAD') {
          const readRejection = getRouteRejectionStatus(request, { connection: getConnection(ctx) })
          if (readRejection !== undefined) {
            json(response, readRejection, { error: readRejection === 401 ? 'unauthorized' : 'forbidden' })
            return
          }
          const payload = await status(options, target)
          response.writeHead(200, {
            'content-type': 'application/json; charset=utf-8',
            'cache-control': 'no-store',
          })
          response.end(request.method === 'HEAD' ? undefined : JSON.stringify(payload))
          return
        }
        if (request.method !== 'POST') {
          response.writeHead(405, { allow: 'GET, HEAD, POST' })
          response.end()
          return
        }
        if (!isTrustedUpdateRequest(request)) {
          json(response, 403, { error: 'Rejected non-local or cross-origin update request.' })
          return
        }
        const writeRejection = getRouteWriteRejectionStatus(request, { connection: getConnection(ctx) })
        if (writeRejection !== undefined) {
          json(response, writeRejection, { error: writeRejection === 401 ? 'unauthorized' : 'forbidden' })
          return
        }
        if (installing) {
          json(response, 409, { error: 'This plugin is already updating.' })
          return
        }
        const lockState = checkAndCleanProfileLock(target.profileDir)
        if (lockState.locked) {
          json(response, 409, { error: `Another package installation is currently in progress${lockState.pid ? ` (PID ${lockState.pid})` : ''}.` })
          return
        }
        installing = true
        try {
          const before = await status(options, target)
          if (before.latestVersion === undefined) {
            json(response, 503, { error: 'The latest version is temporarily unavailable.' })
            return
          }
          if (!before.updateAvailable) {
            json(response, 200, before)
            return
          }
          await installExact(target, `${options.packageName}@${before.latestVersion}`, options)
          json(response, 200, {
            ...before,
            updatedVersion: before.latestVersion,
            restartRequired: true,
          })
        } finally {
          installing = false
        }
      } catch (error) {
        ctx?.logger?.warn?.(`[dsh-image-gen] plugin updater failed: ${String(error)}`)
        json(response, 503, { error: 'Plugin update failed; see server logs.' })
      }
    },
  })
}
