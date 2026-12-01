import { afterEach, describe, expect, it, vi } from 'vitest'
import { EventEmitter } from 'node:events'
import fs from 'node:fs'
import path from 'node:path'
import { PassThrough } from 'node:stream'
import { spawn } from 'node:child_process'
import { normalizePhoneIdentity, spawnWpdHelper, STOPPED, validatePhoneObject, WpdSession, type PhoneObject } from '../src/device/wpd.ts'
import type { BridgeProcess } from '../src/device/mtp-bridge.ts'
import { POWERSHELL } from '../src/shell/powershell.ts'

vi.mock('node:child_process', () => ({ spawn: vi.fn() }))
const udid = '00008140-0011223344556677'
const identity = '000081400011223344556677'
const object: PhoneObject = { objectId: 'id-1', persistentId: 'persistent-1', name: 'IMG_0001.HEIC', bytes: 120,
  path: '\\Internal Storage\\202611_a\\IMG_0001.HEIC', canDelete: true }
const hash = 'a'.repeat(64)
const backup = { object, bytes: 120, sha256: hash, destination: path.resolve('backup.heic') }
afterEach(() => vi.restoreAllMocks())

type Handler = (req: Record<string, unknown>) => unknown | undefined

/** A stand-in for wpd-helper.ps1: answers each JSON line through `handle`; undefined leaves it unanswered. */
function fakeHelper(handle: Handler) {
  const stdin = new PassThrough(), stdout = new PassThrough(), stderr = new PassThrough()
  const events = new EventEmitter()
  const requests: Record<string, unknown>[] = []
  let buffered = ''
  const kill = vi.fn(() => queueMicrotask(() => events.emit('exit', null)))
  stdin.on('data', (chunk: Buffer) => {
    buffered += chunk.toString('utf8')
    let nl
    while ((nl = buffered.indexOf('\n')) >= 0) {
      const req = JSON.parse(buffered.slice(0, nl)) as Record<string, unknown>
      buffered = buffered.slice(nl + 1)
      requests.push(req)
      if (req.op === 'exit') { stdout.write(`${JSON.stringify({ id: req.id, ok: true, bytes: 0 })}\n`); queueMicrotask(() => events.emit('exit', 0)); continue }
      const result = req.op === 'open' ? { deviceId: 'device', serial: identity, deleteSupported: true } : handle(req)
      if (result === undefined) continue
      const reply = result instanceof Error ? { id: req.id, ok: false, bytes: 0, error: result.message, code: 'error' } : { id: req.id, ok: true, bytes: 0, result }
      stdout.write(`${JSON.stringify(reply)}\n`)
    }
  })
  const child: BridgeProcess = { stdin, stdout, stderr, kill, on: (event: string, listener: (...a: unknown[]) => void) => events.on(event, listener) } as BridgeProcess
  const spawnFn = vi.fn(() => child)
  return { spawnFn, requests, kill }
}

describe('strict Windows phone identity', () => {
  it('accepts the modern and legacy UDID formats, without treating a name or partial serial as an identity', () => {
    expect(normalizePhoneIdentity(udid)).toBe(identity)
    expect(normalizePhoneIdentity('A'.repeat(40))).toBe('a'.repeat(40))
    for (const value of ['iPhone', 'C02ABCDEF123', 'phone-' + udid, udid + '-other']) {
      expect(() => normalizePhoneIdentity(value)).toThrow('UDID')
    }
  })

  it('requires the persistent object identity and known nonempty bytes', () => {
    validatePhoneObject(object)
    for (const invalid of [{ ...object, persistentId: '' }, { ...object, objectId: '' }, { ...object, bytes: 0 }, { ...object, bytes: NaN }]) {
      expect(() => validatePhoneObject(invalid)).toThrow('unambiguous')
    }
  })
})

describe('one Windows connection for a whole clean-up', () => {
  it('starts the helper and proves the phone once, however many requests follow', async () => {
    const h = fakeHelper(req => req.op === 'hash' ? { object, bytes: 120, sha256: hash } : { gone: [] })
    const session = new WpdSession(udid, h.spawnFn)
    await session.hash(object)
    await session.hash(object)
    await session.confirm([object])
    expect(h.spawnFn).toHaveBeenCalledOnce()
    expect(h.requests.filter(r => r.op === 'open')).toEqual([expect.objectContaining({ udid: identity })])
    await session.close()
    expect(h.requests.at(-1)?.op).toBe('exit')
  })

  it('refuses a helper that opened a different phone', async () => {
    const h = fakeHelper(() => ({ object, bytes: 120, sha256: hash }))
    const session = new WpdSession('1'.repeat(24), h.spawnFn)
    await expect(session.hash(object)).rejects.toThrow('identity')
  })

  it('does not accept a changed resource identity or unexpected byte count', async () => {
    const h = fakeHelper(() => ({ object: { ...object, persistentId: 'changed' }, bytes: 120, sha256: hash }))
    await expect(new WpdSession(udid, h.spawnFn).hash(object)).rejects.toThrow('changed')
  })

  it('keeps files Windows did not accept as failures, with the reason it gave', async () => {
    const second = { ...object, objectId: 'id-2', persistentId: 'persistent-2', name: 'IMG_0001.MOV' }
    const h = fakeHelper(() => ({ requested: [], failed: [{ objectId: 'id-1', reason: 'Driver refused' }] }))
    const result = await new WpdSession(udid, h.spawnFn).remove([backup, { ...backup, object: second }])
    expect(result.requested.size).toBe(0)
    expect(result.failed.get('id-1')).toBe('Driver refused')
    expect(result.failed.get('id-2')).toMatch(/did not delete/)
  })

  it('rejects success for an object that was never authorized', async () => {
    const h = fakeHelper(() => ({ requested: ['other-photo'], failed: [] }))
    await expect(new WpdSession(udid, h.spawnFn).remove([backup])).rejects.toThrow('did not confirm')
  })

  it('rejects a confirmation naming an object it was not asked about', async () => {
    const h = fakeHelper(() => ({ gone: ['other-photo'] }))
    await expect(new WpdSession(udid, h.spawnFn).confirm([object])).rejects.toThrow('unreadable')
  })

  it('refuses a size mismatch, duplicate object or relative backup before starting Windows', async () => {
    const h = fakeHelper(() => ({ requested: [], failed: [] }))
    const session = new WpdSession(udid, h.spawnFn)
    await expect(session.remove([{ ...backup, bytes: backup.bytes + 1 }])).rejects.toThrow('incomplete')
    await expect(session.remove([backup, backup])).rejects.toThrow('incomplete')
    await expect(session.remove([{ ...backup, destination: 'relative.heic' }])).rejects.toThrow('incomplete')
    expect(h.spawnFn).not.toHaveBeenCalled()
  })

  it('rejects pre-cancelled work without starting Windows', async () => {
    const h = fakeHelper(() => ({}))
    const controller = new AbortController()
    controller.abort()
    await expect(new WpdSession(udid, h.spawnFn).inventory([object.name], [object.bytes], controller.signal)).rejects.toThrow()
    expect(h.spawnFn).not.toHaveBeenCalled()
  })

  it('stops the helper when cancelled mid-request, and says a delete may have completed', async () => {
    const h = fakeHelper(() => undefined)
    const controller = new AbortController()
    const pending = new WpdSession(udid, h.spawnFn).remove([backup], controller.signal)
    await vi.waitFor(() => expect(h.requests.some(r => r.op === 'delete')).toBe(true))
    controller.abort()
    await expect(pending).rejects.toThrow(STOPPED)
    expect(h.kill).toHaveBeenCalled()
  })

  it('stops a helper that stops answering', async () => {
    const h = fakeHelper(() => undefined)
    await expect(new WpdSession(udid, h.spawnFn, 50).hash(object)).rejects.toThrow('10 minutes')
    expect(h.kill).toHaveBeenCalled()
  })
})

describe.skipIf(process.platform !== 'win32')('Windows helper process', () => {
  it('runs the helper with the full PowerShell path, non-interactively', () => {
    const exists = fs.existsSync.bind(fs)
    vi.spyOn(fs, 'existsSync').mockImplementation(file => /wpd[\\/](?:MediaDevices\.dll|wpd-helper\.ps1)$/.test(String(file)) || exists(file))
    vi.mocked(spawn).mockReturnValue({} as ReturnType<typeof spawn>)
    spawnWpdHelper()
    const [command, args] = vi.mocked(spawn).mock.calls[0]!
    // By full path, so a trimmed PATH can't break iPhone cleanup (src/shell/powershell.ts).
    expect(command).toBe(POWERSHELL)
    expect(String(command)).toMatch(/powershell\.exe$/i)
    expect(args).toContain('-NonInteractive')
    expect(String(args?.at(-1))).toMatch(/wpd-helper\.ps1$/)
  })
})
