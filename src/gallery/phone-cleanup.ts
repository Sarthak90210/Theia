import fs from 'node:fs'
import path from 'node:path'
import type { DeviceSource } from '../device/types.ts'
import type { OpenVault } from '../vault/vault.ts'

/**
 * Before Theia deletes anything from the iPhone, each file's bytes are compared
 * once, at the moment of deletion: the Windows helper locks the vault's copy,
 * reads it and the exact phone object it is about to delete, and deletes only
 * when both match the checksum the save recorded (src/device/wpd-helper.ps1).
 *
 * This step reads no file contents. It checks what is cheap to know: the save
 * verified every file, each vault copy is there at its saved size, nothing on
 * the phone changed since the save, and every file the phone has for the item
 * (the original, a Live Photo's video, the edited version, the edit recipe)
 * has a saved copy, so no part of an item is ever left only on the phone.
 */

export interface CheckedFile {
  /** Path on the phone, over AFC. */
  devicePath: string
  name: string
  size: number
  /** The checksum the save recorded; the deletion compares both copies to it. */
  sha256: string
  /** Where its copy is in the vault. */
  vaultPath: string
  destination: string
  sourceMtimeMs: number
}

export type CheckResult = { ok: true; files: CheckedFile[] } | { ok: false; reason: string }

interface VaultRow {
  path: string
  sha256: string
  bytes: number
  verify_level: number
  encrypted_path: string | null
}

/**
 * Check one item for deletion from the phone. `devicePaths` is every file the
 * phone has for it; `atSave` is each file's size and modification time when
 * it was saved, when known.
 */
export async function checkForDeletion(
  vault: OpenVault,
  assetId: number,
  device: DeviceSource,
  devicePaths: string[],
  atSave: Map<string, { size: number; mtimeMs: number }>,
  signal?: AbortSignal,
): Promise<CheckResult> {
  const { db, layout } = vault
  const asset = db.prepare(`SELECT deleted_at, hidden FROM asset WHERE id = ?`).get(assetId) as
    | { deleted_at: number | null; hidden: number }
    | undefined
  if (!asset) return { ok: false, reason: "it isn't in the vault" }
  if (asset.deleted_at !== null) return { ok: false, reason: "it's in the vault's Recently Deleted" }
  const rows = db.prepare(`SELECT path, sha256, bytes, verify_level, encrypted_path FROM file WHERE asset_id = ?`).all(assetId) as VaultRow[]
  if (rows.some((r) => r.encrypted_path)) return { ok: false, reason: "it's hidden in the vault, so its copy can't be re-read without the passcode" }
  if (!devicePaths.length) return { ok: false, reason: 'no files found for it on the phone' }
  if (new Set(devicePaths).size !== devicePaths.length) return { ok: false, reason: 'the source manifest contains a repeated file' }

  // The save checked each file's checksum, and each copy is still there at that size.
  // Asynchronous: on a USB hard drive each of these can take a second, and
  // the synchronous calls held the window up while they did.
  const destinations = new Map<VaultRow, string>()
  const root = await fs.promises.realpath(layout.media)
  for (const r of rows) {
    const name = path.posix.basename(r.path)
    if (r.verify_level < 2 || r.bytes <= 0 || !/^[a-f0-9]{64}$/.test(r.sha256)) return { ok: false, reason: `${name} was never fully verified in the vault` }
    const st = await fs.promises.stat(path.join(layout.media, ...r.path.split('/'))).catch(() => null)
    if (!st) return { ok: false, reason: `${name} is missing from the vault` }
    const abs = await safeSavedPath(root, r.path)
    if (st.size !== r.bytes || (await fs.promises.stat(abs)).size !== r.bytes) return { ok: false, reason: `${name} in the vault is not the size it was saved at` }
    destinations.set(r, abs)
  }

  // Each file on the phone is unchanged since the save and has its own saved copy.
  const unused = [...rows]
  const files: CheckedFile[] = []
  for (const p of devicePaths) {
    if (signal?.aborted) return { ok: false, reason: 'stopped' }
    const name = path.posix.basename(p)
    let st
    try {
      st = await device.stat(p)
    } catch (e) {
      return { ok: false, reason: `couldn't read ${name} on the phone (${(e as Error).message})` }
    }
    const before = atSave.get(p)
    if (!before) return { ok: false, reason: `${name} has no source identity recorded from the save` }
    if (st.isDirectory || st.size <= 0 || before.size !== st.size || before.mtimeMs !== st.mtimeMs) {
      return { ok: false, reason: `${name} changed on the phone after it was saved` }
    }
    const sameSize = unused.filter((r) => r.bytes === st.size)
    const sameName = sameSize.filter((r) => path.posix.basename(r.path).toLowerCase() === name.toLowerCase())
    const row = sameSize.length === 1 ? sameSize[0] : sameName.length === 1 ? sameName[0] : undefined
    if (!row) {
      return { ok: false, reason: sameSize.length ? `${name} matches more than one copy in the vault` : `${name} on the phone doesn't match any copy in the vault` }
    }
    unused.splice(unused.indexOf(row), 1)
    files.push({ devicePath: p, name, size: st.size, sha256: row.sha256, vaultPath: row.path, destination: destinations.get(row)!, sourceMtimeMs: st.mtimeMs })
  }
  if (unused.length) return { ok: false, reason: 'the source and saved file manifests do not match completely' }
  if (signal?.aborted) return { ok: false, reason: 'stopped' }
  return { ok: true, files }
}

/** Never read or authorize deletion against a path outside this vault. `root` is the vault's media folder, resolved. */
async function safeSavedPath(root: string, relative: string): Promise<string> {
  if (path.isAbsolute(relative) || relative.split(/[\\/]/).some(p => !p || p === '.' || p === '..')) throw new Error('Unsafe saved file path.')
  let current = root
  for (const part of relative.split(/[\\/]/)) {
    current = path.join(current, part)
    if ((await fs.promises.lstat(current)).isSymbolicLink()) throw new Error('A saved copy is a symbolic link or junction.')
  }
  const resolved = await fs.promises.realpath(current)
  if (!resolved.startsWith(root + path.sep)) throw new Error('A saved copy escaped the vault.')
  return resolved
}

/**
 * One line per deleted file, appended to the vault's clean-up log and flushed
 * to the disk, so there is always a record. Asynchronous: on a USB hard drive
 * the flush alone held the window up 1.7 s.
 */
export async function logDeletion(logFile: string, entry: DeletionEntry): Promise<void> {
  await logDeletions(logFile, [entry])
}

export interface DeletionEntry { at: string; phone: string; item: string; files: CheckedFile[] }

/** Several entries with one write and one flush. */
export async function logDeletions(logFile: string, entries: DeletionEntry[]): Promise<void> {
  if (!entries.length) return
  await fs.promises.mkdir(path.dirname(logFile), { recursive: true })
  const file = await fs.promises.open(logFile, 'a')
  try {
    await file.write(entries.map(e => `${JSON.stringify(e)}\n`).join(''))
    await file.sync()
  } finally {
    await file.close()
  }
}
