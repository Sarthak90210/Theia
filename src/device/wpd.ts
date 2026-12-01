import { spawn } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { POWERSHELL } from '../shell/powershell.ts'
import { MtpBridge, type BridgeProcess } from './mtp-bridge.ts'

/** Windows Portable Devices objects, never AFC filesystem deletion. */
export interface PhoneObject {
  objectId: string
  persistentId: string
  name: string
  bytes: number
  path: string
  /** The driver's own flag. Advisory only: Apple's driver never reports it, which reads as false. */
  canDelete: boolean
}

export interface WpdInventory {
  deviceId: string
  serial: string
  deleteSupported: boolean
  /** Every file Windows listed on the phone. None means a locked iPhone, which shares nothing. */
  files?: number
  objects: PhoneObject[]
}

export interface VerifiedWpdFile {
  object: PhoneObject
  bytes: number
  sha256: string
  /** The exact plaintext backup; held read-only and write/delete-locked during deletion. */
  destination: string
}

export function normalizePhoneIdentity(value: string): string {
  const clean = value.trim().toLowerCase().replaceAll('-', '')
  if (!/^(?:[a-f0-9]{24}|[a-f0-9]{40})$/.test(clean)) throw new Error('The iPhone identifier is not a recognized UDID.')
  return clean
}

export function validatePhoneObject(value: PhoneObject): void {
  if (!value || !value.objectId || !value.persistentId || !value.name || !value.path ||
      !Number.isSafeInteger(value.bytes) || value.bytes <= 0 || typeof value.canDelete !== 'boolean' ||
      value.path.includes('\0')) throw new Error('Windows did not provide an unambiguous file identity.')
}

const HELPER = 'wpd-helper.ps1'

function helperDirectory(): string {
  const here = path.dirname(fileURLToPath(import.meta.url))
  const candidates = [path.join(here, 'wpd'), path.resolve(here, '../../dist-app/wpd'), path.resolve(here, '../../.release-tools/wpd')]
  const found = candidates.find(dir => fs.existsSync(path.join(dir, 'MediaDevices.dll')) && fs.existsSync(path.join(dir, HELPER)))
  if (!found) throw new Error('The Windows photo helper is missing. Rebuild or reinstall Theia before deleting from an iPhone.')
  return found
}

export function spawnWpdHelper(): BridgeProcess {
  if (process.platform !== 'win32') throw new Error('Deleting iPhone photos requires Windows Portable Devices.')
  return spawn(POWERSHELL, ['-NoLogo', '-NoProfile', '-NonInteractive', '-STA', '-ExecutionPolicy', 'Bypass', '-File', path.join(helperDirectory(), HELPER)],
    { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] })
}

export const STOPPED = 'Stopped. Any delete already accepted by Windows may have completed.'

/**
 * One Windows connection to one iPhone for a whole clean-up: wpd-helper.ps1
 * started once, the phone found and its identity proven once. The one-shot
 * helper this replaces did both for every item, about 5 s each.
 *
 * Cancelling, or a request that runs past `timeoutMs`, stops the helper. A
 * request already handed to Windows may have completed by then.
 */
export class WpdSession {
  private readonly identity: string
  private child: BridgeProcess | null = null
  private bridge: MtpBridge | null = null
  private opening: Promise<{ deviceId: string; serial: string; deleteSupported: boolean }> | null = null

  constructor(udid: string, private readonly spawnFn: () => BridgeProcess = spawnWpdHelper, private readonly timeoutMs = 600_000) {
    this.identity = normalizePhoneIdentity(udid)
  }

  /** The phone's files with one of these names or sizes. Sizes too, because Apple's driver renames some files. */
  async inventory(names: string[], sizes: number[], signal?: AbortSignal): Promise<WpdInventory> {
    if (!names.length || names.some(name => !name || /[\\/\0]/.test(name))) throw new Error('Choose specific iPhone filenames to verify.')
    if (sizes.some(size => !Number.isSafeInteger(size) || size <= 0)) throw new Error('Choose specific iPhone file sizes to verify.')
    const result = await this.call<WpdInventory>('inventory', { names: [...new Set(names)], sizes: [...new Set(sizes)] }, signal)
    if (!result.deviceId || result.serial !== this.identity || !Array.isArray(result.objects) || typeof result.deleteSupported !== 'boolean') {
      throw new Error('Windows could not establish the selected iPhone identity.')
    }
    for (const object of result.objects) validatePhoneObject(object)
    return result
  }

  /** Hashes the driver's actual representation; a transcoded representation will fail the later match. */
  async hash(object: PhoneObject, signal?: AbortSignal): Promise<{ object: PhoneObject; bytes: number; sha256: string }> {
    validatePhoneObject(object)
    const result = await this.call<{ object: PhoneObject; bytes: number; sha256: string }>('hash', { object }, signal)
    validatePhoneObject(result.object)
    if (!/^[a-f0-9]{64}$/.test(result.sha256) || result.bytes !== object.bytes ||
        result.object.objectId !== object.objectId || result.object.persistentId !== object.persistentId) {
      throw new Error('The Windows photo object changed while it was verified.')
    }
    return result
  }

  /**
   * One item's files. The helper locks and reads every vault copy and every
   * phone object before deleting any of them, and stops the item at the first
   * refusal. `requested` is what Windows accepted; `confirm` says what is gone.
   */
  async remove(files: VerifiedWpdFile[], signal?: AbortSignal): Promise<{ requested: Set<string>; failed: Map<string, string> }> {
    if (!files.length) throw new Error('There are no verified iPhone files to delete.')
    const ids = new Set<string>()
    for (const file of files) {
      validatePhoneObject(file.object)
      if (file.bytes !== file.object.bytes || !/^[a-f0-9]{64}$/.test(file.sha256) ||
          !path.isAbsolute(file.destination) || ids.has(file.object.objectId)) throw new Error('The delete request is incomplete or ambiguous.')
      ids.add(file.object.objectId)
    }
    const result = await this.call<{ requested: string[]; failed: { objectId: string; reason: string }[] }>('delete', { files }, signal)
    if (!Array.isArray(result.requested) || !Array.isArray(result.failed) || result.requested.some(id => !ids.has(id))) {
      throw new Error('Windows did not confirm which iPhone files were removed. Nothing will be retried automatically.')
    }
    const requested = new Set(result.requested)
    const failed = new Map(result.failed.map(f => [f.objectId, f.reason]))
    for (const id of ids) if (!requested.has(id) && !failed.has(id)) failed.set(id, 'Windows did not delete it.')
    return { requested, failed }
  }

  /** The object IDs that are no longer on the phone, from fresh listings of their folders. */
  async confirm(objects: PhoneObject[], signal?: AbortSignal): Promise<Set<string>> {
    if (!objects.length) return new Set()
    for (const object of objects) validatePhoneObject(object)
    const asked = new Set(objects.map(o => o.objectId))
    const result = await this.call<{ gone: string[] }>('confirm', { objects }, signal)
    if (!Array.isArray(result.gone) || result.gone.some(id => !asked.has(id))) throw new Error('Windows returned an unreadable deletion check.')
    return new Set(result.gone)
  }

  /** Loads the pinned library and hashing code without touching a phone. */
  async selfTest(): Promise<{ ok: boolean; version: string; sha256: string }> {
    this.start()
    return this.guard(this.bridge!.call('self-test'))
  }

  async close(): Promise<void> {
    await this.bridge?.close().catch(() => {})
  }

  private start(): MtpBridge {
    if (!this.bridge) {
      const child = this.spawnFn()
      this.child = child
      this.bridge = MtpBridge.start(() => child)
    }
    return this.bridge
  }

  private async call<T>(op: string, args: Record<string, unknown>, signal?: AbortSignal): Promise<T> {
    signal?.throwIfAborted()
    const bridge = this.start()
    this.opening ??= bridge.call<{ deviceId: string; serial: string; deleteSupported: boolean }>('open', { udid: this.identity })
    const opened = await this.guard(this.opening, signal)
    if (!opened.deviceId || opened.serial !== this.identity) throw new Error('Windows could not establish the selected iPhone identity.')
    return this.guard(bridge.call<T>(op, args), signal)
  }

  /** Stops the helper on cancel or timeout; the pending request then fails with that reason. */
  private guard<T>(work: Promise<T>, signal?: AbortSignal): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      let settled = false
      const stop = (reason: string) => {
        if (settled) return
        settled = true
        cleanup()
        this.child?.kill()
        reject(new Error(reason))
      }
      const onAbort = () => stop(STOPPED)
      const timer = setTimeout(() => stop('Windows took more than 10 minutes to answer for the iPhone. Nothing more will be deleted in this run.'), this.timeoutMs)
      const cleanup = () => { clearTimeout(timer); signal?.removeEventListener('abort', onAbort) }
      if (signal?.aborted) return onAbort()
      signal?.addEventListener('abort', onAbort, { once: true })
      work.then(
        value => { if (settled) return; settled = true; cleanup(); resolve(value) },
        (e: Error) => { if (settled) return; settled = true; cleanup(); reject(e) },
      )
    })
  }
}

/** One-off inventory for diagnostics (scripts/probe-wpd.ts). Read-only. */
export async function wpdInventory(udid: string, names: string[], sizes: number[], signal?: AbortSignal): Promise<WpdInventory> {
  const session = new WpdSession(udid)
  try { return await session.inventory(names, sizes, signal) } finally { await session.close() }
}

/** Loads the pinned managed library and hashing code without accessing a phone. */
export async function wpdHelperSelfTest(): Promise<{ ok: boolean; version: string; sha256: string }> {
  const session = new WpdSession('0'.repeat(24))
  try { return await session.selfTest() } finally { await session.close() }
}
