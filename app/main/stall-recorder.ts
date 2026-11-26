import fs from 'node:fs'
import path from 'node:path'
import { performance } from 'node:perf_hooks'
import Database from 'better-sqlite3'

/**
 * Finds what makes Theia hang on slow disks and slow PCs, in the field.
 *
 * The window waits on this process: while one synchronous call runs here (a
 * SQLite query or an fs.*Sync call against a busy USB hard drive, say) nothing
 * else does. So every synchronous file and database call is timed, cheaply,
 * and a slow one keeps its stack. A heartbeat notices when the process was
 * blocked, and writes the gap with the slow calls inside it to
 * logs\stalls.log. Window requests that take long, even without blocking,
 * are written too, because to the person waiting they look the same.
 */

/** A synchronous call this long is kept, with where it came from. */
const SLOW_CALL_MS = 30
/** A heartbeat this late is a stall worth writing down. */
const STALL_MS = 200
/** A window request this long is written down even when nothing blocked. */
const SLOW_REQUEST_MS = 1500
const TICK_MS = 50

interface SlowCall { what: string; ms: number; end: number; stack: string }

let slow: SlowCall[] = []
let logFile: string | null = null
let pending: string[] = []
let writing = false
const inFlight = new Map<number, { channel: string; start: number }>()
let nextRequest = 1

function stackHere(): string {
  // Drop the message line and this file's own frames: here, note() and the wrapper.
  const lines = (new Error().stack ?? '').split('\n').slice(4)
  return lines
    .map((l) => l.trim().replace(/^at /, ''))
    .filter((l) => !l.startsWith('node:') && !l.includes('(node:') && !l.includes('node_modules'))
    .slice(0, 5)
    .map((l) => decodeURI(l).replace(/\(?(file:\/\/\/)?[^()]*?[\\/](app|src|test)[\\/]/, '$2/').replace(/\)$/, ''))
    .join(' < ')
}

function note(what: string, start: number) {
  const end = performance.now()
  const ms = end - start
  if (ms < SLOW_CALL_MS) return
  slow.push({ what, ms, end, stack: stackHere() })
  if (slow.length > 200) slow = slow.slice(-100)
}

function timed<F extends (...a: never[]) => unknown>(what: (self: unknown, args: unknown[]) => string, fn: F): F {
  const wrapped = function (this: unknown, ...args: never[]) {
    const start = performance.now()
    try {
      return fn.apply(this, args)
    } finally {
      if (performance.now() - start >= SLOW_CALL_MS) note(what(this, args), start)
    }
  }
  // Keep what hangs off the original, such as fs.realpathSync.native.
  return Object.assign(wrapped, fn) as unknown as F
}

function short(v: unknown): string {
  const s = typeof v === 'string' ? v : Buffer.isBuffer(v) ? `<${v.length} bytes>` : typeof v === 'number' ? String(v) : ''
  return s.length > 140 ? `${s.slice(0, 140)}…` : s
}

function patchFs() {
  const target = fs as unknown as Record<string, unknown>
  for (const name of Object.keys(fs)) {
    if (!name.endsWith('Sync') || typeof target[name] !== 'function') continue
    target[name] = timed((_self, args) => `fs.${name} ${short(args[0])}`, target[name] as (...a: never[]) => unknown)
  }
}

function patchSqlite() {
  const proto = Database.prototype as unknown as Record<string, unknown>
  const sql = (self: unknown) => short((self as { source?: string }).source?.replace(/\s+/g, ' ') ?? '')
  const file = (self: unknown) => path.basename((self as { name?: string }).name ?? '')
  for (const name of ['exec', 'pragma'] as const) {
    proto[name] = timed((self, args) => `sqlite ${file(self)} ${name} ${short(String(args[0]).replace(/\s+/g, ' '))}`, proto[name] as (...a: never[]) => unknown)
  }
  // Statements are a native class reached only through an instance.
  const probe = new Database(':memory:')
  const statement = Object.getPrototypeOf(probe.prepare('SELECT 1')) as Record<string, unknown>
  probe.close()
  for (const name of ['run', 'get', 'all'] as const) {
    statement[name] = timed((self) => `sqlite ${name} ${sql(self)}`, statement[name] as (...a: never[]) => unknown)
  }
  const iterate = statement.iterate as (...a: unknown[]) => Iterator<unknown>
  statement.iterate = function* (this: unknown, ...args: unknown[]) {
    const it = iterate.apply(this, args)
    for (;;) {
      const start = performance.now()
      const step = it.next()
      // Each step is its own synchronous read; a slow one is a stall like any other.
      if (performance.now() - start >= SLOW_CALL_MS) note(`sqlite iterate ${sql(this)}`, start)
      if (step.done) return
      yield step.value
    }
  }
}

function write(line: string) {
  if (!logFile) return
  pending.push(line)
  if (writing) return
  writing = true
  const file = logFile
  void (async () => {
    try {
      await fs.promises.mkdir(path.dirname(file), { recursive: true })
      const size = (await fs.promises.stat(file).catch(() => null))?.size ?? 0
      if (size > 2 * 1024 * 1024) await fs.promises.rename(file, `${file}.old`).catch(() => {})
      while (pending.length) {
        const batch = pending.join('')
        pending = []
        await fs.promises.appendFile(file, batch)
      }
    } catch {
      pending = []
    } finally {
      writing = false
    }
  })()
}

function heartbeat() {
  let last = performance.now()
  const timer = setInterval(() => {
    const now = performance.now()
    const gap = now - last
    last = now
    if (gap < TICK_MS + STALL_MS) {
      if (slow.length && now - slow[0]!.end > 10_000) slow = slow.filter((c) => now - c.end <= 10_000)
      return
    }
    const inside = slow.filter((c) => c.end >= now - gap - 5).sort((a, b) => b.ms - a.ms)
    const requests = [...inFlight.values()].map((r) => `${r.channel} (${Math.round(now - r.start)} ms)`)
    let entry = `${new Date().toISOString()} blocked ${Math.round(gap - TICK_MS)} ms`
    if (requests.length) entry += ` · waiting: ${requests.join(', ')}`
    entry += '\n'
    for (const c of inside.slice(0, 8)) entry += `    ${Math.round(c.ms)} ms  ${c.what}\n        at ${c.stack}\n`
    if (!inside.length) entry += '    no single slow file or database call: JavaScript work, or many small calls\n'
    write(entry)
    slow = slow.filter((c) => c.end < now - gap - 5)
  }, TICK_MS)
  timer.unref()
}

/** Call once, before the vaults open. Writes to `<logDir>\stalls.log`. */
export function startStallRecorder(logDir: string) {
  logFile = path.join(logDir, 'stalls.log')
  patchFs()
  patchSqlite()
  heartbeat()
}

/** Wraps a window request, so a slow one is written down with its name. */
export async function recordRequest<T>(channel: string, run: () => Promise<T>): Promise<T> {
  const id = nextRequest++
  const start = performance.now()
  inFlight.set(id, { channel, start })
  try {
    return await run()
  } finally {
    inFlight.delete(id)
    const ms = performance.now() - start
    if (ms >= SLOW_REQUEST_MS) write(`${new Date().toISOString()} slow request ${channel}: ${Math.round(ms)} ms\n`)
  }
}

/** A frame the window itself took too long to draw: its scripts, layout or painting. */
export function recordWindowStall(ms: number, detail: string) {
  const clean = detail.replace(/[\r\n]+/g, ' ').slice(0, 600)
  write(`${new Date().toISOString()} window frame ${Math.round(ms)} ms${clean ? ` · ${clean}` : ''}\n`)
}

/**
 * Where the time went in long work made of steps, such as a save with iPhone
 * clean-up: written to the log only when the whole took `minMs` or more.
 */
export class StepTimer {
  private readonly start = performance.now()
  private last = this.start
  private readonly steps = new Map<string, number>()
  /** Time since the previous lap goes to `name`. */
  lap(name: string) {
    const now = performance.now()
    this.add(name, now - this.last)
    this.last = now
  }
  add(name: string, ms: number) {
    this.steps.set(name, (this.steps.get(name) ?? 0) + ms)
  }
  write(label: string, minMs = 5000) {
    const total = performance.now() - this.start
    if (total < minMs) return
    const s = (ms: number) => (ms >= 1000 ? `${(ms / 1000).toFixed(1)} s` : `${Math.round(ms)} ms`)
    const parts = [...this.steps].filter(([, ms]) => ms >= 50).map(([name, ms]) => `${name} ${s(ms)}`)
    write(`${new Date().toISOString()} ${label} took ${s(total)}: ${parts.join(' · ')}\n`)
  }
}

/** For tests and benchmarks: the slow calls recorded so far. */
export function slowCalls(): readonly SlowCall[] {
  return slow
}
