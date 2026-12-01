import path from 'node:path'
import type { DeviceSource } from '../device/types.ts'
import type { OpenVault } from '../vault/vault.ts'
import type { SaveItem } from '../vault/save.ts'
import { checkForDeletion, logDeletion, logDeletions, type CheckedFile } from './phone-cleanup.ts'
import type { PhoneObject, WpdInventory } from '../device/wpd.ts'

export interface CleanupResult { deleted: number; kept: number; reasons: { item: string; reason: string }[] }
export interface CleanupDeps {
  inventory(names: string[], sizes: number[], signal?: AbortSignal): Promise<WpdInventory>
  hash(object: PhoneObject, signal?: AbortSignal): Promise<{ object: PhoneObject; bytes: number; sha256: string }>
  /** Compares each phone object and its locked vault copy to `sha256`, then deletes. `requested` is what Windows accepted. */
  remove(files: { object: PhoneObject; sha256: string; bytes: number; destination: string }[], signal?: AbortSignal): Promise<{ requested: Set<string>; failed: Map<string, string> }>
  /** The object IDs a fresh listing no longer shows. */
  confirm(objects: PhoneObject[], signal?: AbortSignal): Promise<Set<string>>
  paths(item: SaveItem): Promise<string[]>
  progress(stage: 'checking-deletion' | 'deleting', item: string): void
  /** Time spent per kind of step, for the stall log. */
  time?(step: string, ms: number): void
  signal?: AbortSignal
}

/**
 * Why Windows usually shows no byte-identical original: the iPhone converts
 * photos and videos for computers (HEIC to JPEG) unless told not to, and a
 * converted copy is not the file Theia saved, so it is never deleted.
 */
export const LOCKED = 'Windows could see no photos on the iPhone, which happens when it locks. Keep it unlocked while Theia deletes (Settings › Display & Brightness › Auto-Lock › Never helps for a big batch), then try again.'

/**
 * Apple's Windows driver accepts a delete for a photo edited on the iPhone,
 * hides it from its own listing for a while, and leaves the photo on the
 * phone: 17 of 842 deletions on 2026-11-26, every one an edited photo.
 */
export const EDITED = "It's edited on the iPhone, and Windows can't delete an edited photo: it reports success and leaves it on the phone. It stays on the iPhone; delete it there yourself if you want."

export const STILL_THERE = 'Windows said it was deleted, but the iPhone still has it. It stays on the iPhone; delete it there yourself if you want.'

export const CONVERTED_HINT = 'If the iPhone converts photos for computers, set Settings › Photos › Transfer to Mac or PC to Keep Originals, then try again.'

/**
 * All selected items pass the cheap checks before the first driver deletion is
 * requested. The bytes are compared once, by `remove`, right before it deletes.
 */
export async function cleanupSavedPhone(vault: OpenVault, udid: string, device: DeviceSource, items: SaveItem[],
  assets: Record<string, number>, deps: CleanupDeps): Promise<CleanupResult> {
  const result: CleanupResult = { deleted: 0, kept: 0, reasons: [] }
  const keep = (item: SaveItem, reason: string) => { result.kept++; result.reasons.push({ item: item.files[0]?.name ?? item.key, reason }) }
  const plans: {item: SaveItem;files:CheckedFile[];objects:PhoneObject[]}[] = []
  let inventory: WpdInventory | undefined
  let inventoryFailure: Error | undefined
  const log = path.join(path.dirname(vault.layout.db), 'iphone-cleanup.jsonl')
  for (const item of items) {
    try {
      if (deps.signal?.aborted) throw new Error('Stopped before iPhone deletion.')
      if (item.cloud || !assets[item.key]) throw new Error('Every component was not saved successfully in this run.')
      const assetId = assets[item.key]!
      const row = vault.db.prepare('SELECT source_uuid FROM asset WHERE id = ?').get(assetId) as {source_uuid:string|null}|undefined
      if (!item.sourceUuid || !row) throw new Error('The saved item identity does not match the selected iPhone item.')
      // The same bytes were already in the vault from another source (a folder
      // import, say), so this save added nothing for it. Only a copy saved from
      // this iPhone item authorizes deleting it.
      if (row.source_uuid !== item.sourceUuid) throw new Error('It was already in the vault from an earlier import, so this save made no copy of its own. It stays on the iPhone; delete it there yourself if you want.')
      if (item.edited) throw new Error(EDITED)
      deps.progress('checking-deletion', item.files[0]?.name ?? item.key)
      const snapshots = new Map(item.files.filter(f => f.sourcePath && f.size !== null && f.sourceMtimeMs !== undefined)
        .map(f => [f.sourcePath!, {size:f.size!,mtimeMs:f.sourceMtimeMs!}]))
      let at = performance.now()
      const paths = await deps.paths(item)
      const checked = await checkForDeletion(vault, assetId, device, paths, snapshots, deps.signal)
      deps.time?.('checks', performance.now() - at)
      if (!checked.ok) throw new Error(checked.reason)
      if (inventoryFailure) throw inventoryFailure
      if (!inventory) {
        const files = items.flatMap(i => i.files)
        at = performance.now()
        try { inventory = await deps.inventory(files.map(f => f.name), files.flatMap(f => f.size ? [f.size] : []), deps.signal) }
        catch (e) { inventoryFailure = e as Error; throw e }
        finally { deps.time?.('Windows phone listing', performance.now() - at) }
      }
      if (inventory.files === 0) throw new Error(LOCKED)
      if (!inventory.deleteSupported) throw new Error('Windows reports that this iPhone connection doesn\'t allow deleting files.')
      const objects: PhoneObject[] = []
      for (const file of checked.files) {
        // Same size and type. Windows may show the file under a name of its own
        // (QASB6955.JPEG for IMG_3609.JPEG), so the name only breaks ties.
        const ext = path.extname(file.name).toLowerCase()
        // Not o.canDelete: Apple's driver never reports it, so it reads false for every photo.
        const candidates = inventory.objects.filter(o => o.bytes === file.size && path.extname(o.name).toLowerCase() === ext)
        const named = candidates.filter(o => o.name.toLowerCase() === file.name.toLowerCase())
        // One candidate needs no read: the deletion compares its bytes.
        const matches: PhoneObject[] = candidates.length === 1 ? [candidates[0]!] : named.length === 1 ? [named[0]!] : []
        if (!matches.length && candidates.length > 1) {
          at = performance.now()
          for (const candidate of candidates) {
            const current = await deps.hash(candidate, deps.signal)
            if (current.bytes === file.size && current.sha256 === file.sha256) matches.push(current.object)
          }
          deps.time?.('telling same-size files apart', performance.now() - at)
        }
        if (matches.length !== 1) throw new Error(`${file.name}: Windows did not expose one unique, byte-identical original that can be deleted. ${CONVERTED_HINT}`)
        if (objects.some(o => o.objectId === matches[0]!.objectId) || plans.some(p => p.objects.some(o => o.objectId === matches[0]!.objectId))) throw new Error('A Windows object was matched more than once.')
        objects.push(matches[0]!)
      }
      plans.push({item,files:checked.files,objects})
    } catch (e) { keep(item, (e as Error).message) }
  }
  // Deleted and waiting for one listing per folder to confirm it, for the whole batch.
  const pending: {plan: typeof plans[number]}[] = []
  for (const plan of plans) {
    try {
      if (deps.signal?.aborted) throw new Error('Stopped before iPhone deletion.')
      let at = performance.now()
      const currentPaths = await deps.paths(plan.item)
      if (currentPaths.length !== plan.files.length || currentPaths.some(p => !plan.files.some(f => f.devicePath === p))) throw new Error('The iPhone item gained or lost a component during verification.')
      for (const file of plan.files) {
        const current = await device.stat(file.devicePath)
        if (current.size !== file.size || current.mtimeMs !== file.sourceMtimeMs) throw new Error(`${file.name} changed after verification.`)
      }
      // On disk before Windows is asked to delete. If it can't be written, no
      // delete call is made. The helper then locks the vault copies, compares
      // both sides once and deletes.
      await logDeletion(log, { at:new Date().toISOString(),phone:udid,item:`${plan.item.key}:verified-before-delete`,files:plan.files })
      deps.time?.('last checks and record', performance.now() - at)
      deps.progress('deleting', plan.item.files[0]?.name ?? plan.item.key)
      at = performance.now()
      const removed = await deps.remove(plan.files.map((file,i) => ({object:plan.objects[i]!,sha256:file.sha256,bytes:file.size,destination:file.destination})), deps.signal)
      deps.time?.('compare and delete', performance.now() - at)
      if (!plan.objects.every(o => removed.requested.has(o.objectId))) {
        throw new Error([...removed.failed.values()].join('; ') || 'Windows could not confirm deletion of every component. Some may already have been deleted; all saved copies remain intact.')
      }
      pending.push({plan})
    } catch (e) { keep(plan.item, (e as Error).message) }
  }
  if (!pending.length) return result
  // Confirmed even after a cancel: what Windows accepted should be reported truthfully.
  let gone: Set<string>
  const at = performance.now()
  try { gone = await deps.confirm(pending.flatMap(p => p.plan.objects)) }
  catch (e) {
    for (const p of pending) keep(p.plan.item, `Deletion outcome is unconfirmed: ${(e as Error).message}. All saved copies remain intact.`)
    return result
  }
  finally { deps.time?.('confirming deletion', performance.now() - at) }
  const goneForWindows: typeof pending = []
  for (const p of pending) {
    if (p.plan.objects.every(o => gone.has(o.objectId))) goneForWindows.push(p)
    else keep(p.plan.item, 'Windows accepted the delete, but the photo is still listed on the iPhone. All saved copies remain intact.')
  }
  // Windows' own listing isn't the last word: ask the phone over its own
  // connection. A folder that lists proves the connection works, so a missing
  // name means the file is gone.
  const confirmed: typeof pending = []
  const at2 = performance.now()
  try {
    const stillThere = await filesStillOnPhone(device, goneForWindows.flatMap(p => p.plan.files.map(f => f.devicePath)))
    for (const p of goneForWindows) {
      if (p.plan.files.some(f => stillThere.has(f.devicePath))) keep(p.plan.item, STILL_THERE)
      else { result.deleted++; confirmed.push(p) }
    }
  } catch (e) {
    for (const p of goneForWindows) keep(p.plan.item, `Deletion outcome is unconfirmed: ${(e as Error).message}. All saved copies remain intact.`)
  } finally { deps.time?.('checking the iPhone', performance.now() - at2) }
  if (confirmed.length) {
    const now = new Date().toISOString()
    try { await logDeletions(log, confirmed.map(p => ({at:now,phone:udid,item:`${p.plan.item.key}:deleted`,files:p.plan.files}))) }
    catch (e) { for (const p of confirmed) result.reasons.push({item:p.plan.item.key,reason:`Deletion was confirmed, but its final audit entry failed: ${(e as Error).message}`}) }
  }
  return result
}

/**
 * Which of these phone paths are still listed in their folders. The phone may
 * take a moment to drop a deleted file, so what is still there is looked at
 * again a couple of times before it counts.
 */
async function filesStillOnPhone(device: DeviceSource, devicePaths: string[], tries = 3, waitMs = 1000): Promise<Set<string>> {
  let left = new Set(devicePaths)
  for (let attempt = 0; attempt < tries && left.size; attempt++) {
    if (attempt) await new Promise(r => setTimeout(r, waitMs))
    const byDir = new Map<string, string[]>()
    for (const p of left) byDir.set(path.posix.dirname(p), [...(byDir.get(path.posix.dirname(p)) ?? []), p])
    const next = new Set<string>()
    for (const [dir, paths] of byDir) {
      // A folder the phone removed with its last photo lists as empty; a lost connection throws.
      const names = new Set((await device.list(dir)).map(n => n.toLowerCase()))
      for (const p of paths) if (names.has(path.posix.basename(p).toLowerCase())) next.add(p)
    }
    left = next
  }
  return left
}
