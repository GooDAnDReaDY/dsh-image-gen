// @ts-check
// async-task-manager.js — async image generation task management and polling pipeline (#460).
import { EventEmitter } from 'node:events'

export const TASK_STATUSES = {
  QUEUED: 'queued',
  PROCESSING: 'processing',
  COMPLETED: 'completed',
  FAILED: 'failed',
  CANCELLED: 'cancelled',
}

class AsyncTaskRegistry extends EventEmitter {
  constructor() {
    super()
    /** @type {Map<string, object>} */
    this.tasks = new Map()
    /** @type {Map<string, AbortController>} per-task cancellation handles (#612) */
    this.controllers = new Map()
    this.maxRetained = 200
  }

  /**
   * Creates and registers a new async task.
   */
  createTask({ prompt, params = {}, session = null }) {
    const id = `task_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`
    const now = new Date().toISOString()
    const task = {
      id,
      prompt,
      params,
      sessionId: session?.id || session?.header?.id || 'session',
      status: TASK_STATUSES.QUEUED,
      stage: 'Queued in generation pipeline',
      progress: 0,
      createdAt: now,
      startedAt: null,
      completedAt: null,
      result: null,
      error: null,
    }

    if (this.tasks.size >= this.maxRetained) {
      // #558: evict only terminal tasks (completed/failed/cancelled). The oldest
      // entry must never be dropped while it is queued/processing — a live task
      // removed from the map becomes an orphan its poller can no longer find.
      const EVICTABLE = new Set([TASK_STATUSES.COMPLETED, TASK_STATUSES.FAILED, TASK_STATUSES.CANCELLED])
      let evicted = false
      for (const [key, task] of this.tasks) {
        if (EVICTABLE.has(task.status)) {
          this.tasks.delete(key)
          evicted = true
          break
        }
      }
      if (!evicted) {
        throw new Error(
          `Async task registry is full (${this.maxRetained} live tasks are queued or processing). ` +
          `Wait for existing async tasks to finish or poll/cancel them before launching new ones.`
        )
      }
    }

    this.tasks.set(id, task)
    this.emit('task:created', task)
    return task
  }

  getTask(id) {
    return this.tasks.get(id) || null
  }

  updateTask(id, updates = {}) {
    const task = this.tasks.get(id)
    if (!task) return null

    Object.assign(task, updates)
    this.emit('task:updated', task)
    return task
  }

  /**
   * Cancels a task and aborts its in-flight generation signal (#612).
   * Returns the updated task, or null when the id is unknown.
   */
  cancelTask(id, reason = 'Cancelled by user') {
    const task = this.tasks.get(id)
    if (!task) return null

    // Abort first: network/polling sees the cancellation immediately.
    const controller = this.controllers.get(id)
    if (controller && !controller.signal.aborted) {
      try {
        controller.abort(reason instanceof Error ? reason : new Error(reason))
      } catch (_err) { if (_err) { /* best-effort */ } /* abort is best-effort */ }
    }

    if (task.status === TASK_STATUSES.QUEUED || task.status === TASK_STATUSES.PROCESSING) {
      task.status = TASK_STATUSES.CANCELLED
      task.stage = 'Cancelled by user'
      task.completedAt = new Date().toISOString()
      this.emit('task:cancelled', task)
    }
    return task
  }

  /**
   * Executes runner function in background and updates task state.
   * The runner receives (onProgress, signal); the signal aborts on cancelTask,
   * on disposal, or when the caller's exec signal aborts (#612).
   */
  runBackgroundTask(id, runnerFn, { signal: externalSignal = null } = {}) {
    const task = this.tasks.get(id)
    if (!task) return
    if (task.status === TASK_STATUSES.CANCELLED) return

    if (externalSignal?.aborted) {
      task.status = TASK_STATUSES.CANCELLED
      task.stage = 'Cancelled by user'
      task.completedAt = new Date().toISOString()
      this.emit('task:cancelled', task)
      return
    }

    const controller = new AbortController()
    this.controllers.set(id, controller)
    const onExternalAbort = () => { this.cancelTask(id) }
    if (externalSignal) externalSignal.addEventListener('abort', onExternalAbort, { once: true })

    task.status = TASK_STATUSES.PROCESSING
    task.startedAt = new Date().toISOString()
    task.stage = 'Starting generation worker'
    this.emit('task:started', task)

    const onProgress = (update) => {
      if (task.status === TASK_STATUSES.CANCELLED) return
      if (typeof update === 'number') {
        task.progress = Math.min(100, Math.max(0, Math.round(update)))
      } else if (update && typeof update === 'object') {
        if (typeof update.progress === 'number') {
          task.progress = Math.min(100, Math.max(0, Math.round(update.progress)))
        }
        if (update.stage) task.stage = String(update.stage)
      }
      this.emit('task:progress', task)
    }

    // Launch asynchronously without awaiting
    Promise.resolve().then(async () => {
      try {
        const result = await runnerFn(onProgress, controller.signal)
        if (task.status === TASK_STATUSES.CANCELLED || controller.signal.aborted) return

        task.status = TASK_STATUSES.COMPLETED
        task.progress = 100
        task.stage = 'Generation completed'
        task.completedAt = new Date().toISOString()
        task.result = result
        this.emit('task:completed', task)
      } catch (err) {
        if (task.status === TASK_STATUSES.CANCELLED || controller.signal.aborted) return

        task.status = TASK_STATUSES.FAILED
        task.stage = 'Generation failed'
        task.completedAt = new Date().toISOString()
        task.error = err.message || String(err)
        this.emit('task:failed', task)
      } finally {
        if (externalSignal) externalSignal.removeEventListener?.('abort', onExternalAbort)
        this.controllers.delete(id)
      }
    })
  }

  /**
   * Waits for an interval but wakes up immediately on cancellation so a
   * cancelled task cannot leave a poll timer behind (#612). Registers at most
   * one abort listener per signal and removes all of them in one place.
   */
  waitForPollInterval(ms, id, externalSignal = null) {
    const taskSignal = this.controllers.get(id)?.signal || null
    const signals = [externalSignal, taskSignal].filter(Boolean)
    return new Promise((resolve) => {
      if (signals.some((s) => s.aborted)) {
        resolve()
        return
      }
      let timer = null
      const listeners = []
      const finish = () => {
        if (timer) {
          clearTimeout(timer)
          timer = null
        }
        for (const [sig, fn] of listeners) sig.removeEventListener?.('abort', fn)
        listeners.length = 0
        resolve()
      }
      timer = setTimeout(finish, Math.max(0, Number(ms) || 0))
      for (const sig of signals) {
        if (sig.aborted) {
          finish()
          return
        }
        const fn = () => finish()
        sig.addEventListener?.('abort', fn, { once: true })
        listeners.push([sig, fn])
      }
    })
  }

  /**
   * Polls a task until completion or timeout with exponential backoff.
   * Cancellation (cancelTask) and the caller signal both wake the wait
   * immediately instead of after the current backoff interval (#612).
   */
  async pollTaskWithBackoff(id, options = {}) {
    const {
      timeoutMs = 120000,
      initialIntervalMs = 250,
      maxIntervalMs = 2500,
      multiplier = 1.5,
      signal = null,
    } = options

    const start = Date.now()
    let currentInterval = initialIntervalMs

    while (Date.now() - start < timeoutMs) {
      if (signal?.aborted) {
        throw new Error('Task polling aborted')
      }

      const task = this.getTask(id)
      if (!task) {
        throw new Error(`Task "${id}" not found`)
      }

      if (task.status === TASK_STATUSES.COMPLETED) {
        return task
      }
      if (task.status === TASK_STATUSES.FAILED) {
        throw new Error(`Async generation task failed: ${task.error}`)
      }
      if (task.status === TASK_STATUSES.CANCELLED) {
        throw new Error(`Async generation task was cancelled`)
      }

      // Wait interval (abort-aware, timer always cleared)
      await this.waitForPollInterval(currentInterval, id, signal)
      currentInterval = Math.min(maxIntervalMs, Math.round(currentInterval * multiplier))
    }

    const currentTask = this.getTask(id)
    return {
      ...currentTask,
      timedOut: true,
      message: `Polling timed out after ${Math.round(timeoutMs / 1000)}s; task is still running in background.`,
    }
  }

  /**
   * Aborts every live task and drops all registry state. Intended for the
   * plugin disposer (ctx.effect cleanup) — no timers or controllers survive.
   */
  dispose() {
    for (const controller of this.controllers.values()) {
      if (!controller.signal.aborted) {
        try {
          controller.abort(new Error('Async task registry disposed'))
        } catch (_err) { if (_err) { /* best-effort */ } /* abort is best-effort */ }
      }
    }
    this.controllers.clear()
    this.tasks.clear()
  }

  clear() {
    this.dispose()
  }
}

export const defaultTaskRegistry = new AsyncTaskRegistry()

