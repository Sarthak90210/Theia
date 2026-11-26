import path from 'node:path'
import type { DeviceSource } from '../device/types.ts'
import type { OpenVault } from '../vault/vault.ts'
import type { SaveItem } from '../vault/save.ts'
import { checkForDeletion, logDeletion, type CheckedFile } from './phone-cleanup.ts'
import type { PhoneObject, WpdInventory } from '../device/wpd.ts'

export interface CleanupResult { deleted: number; kept: number; reasons: { item: string; reason: string }[] }
export interface CleanupDeps {
  inventory(udid: string, names: string[], sizes: number[], signal?: AbortSignal): Promise<WpdInventory>
  hash(udid: string, object: PhoneObject, signal?: AbortSignal): Promise<{ object: PhoneObject; bytes: number; sha256: string }>
  /** Compares each phone object and its locked vault copy to `sha256`, then deletes. */
  remove(udid: string, files: { object: PhoneObject; sha256: string; bytes: number; destination: string }[], signal?: AbortSignal): Promise<{ deleted: Set<string>; failed: Map<string, string> }>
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
        try { inventory = await deps.inventory(udid, files.map(f => f.name), files.flatMap(f => f.size ? [f.size] : []), deps.signal) }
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
            const current = await deps.hash(udid, candidate, deps.signal)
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
      // If recording authorization fails, no delete call is made. The driver
      // then locks the vault copies, compares both sides once and deletes.
      await logDeletion(log, { at:new Date().toISOString(),phone:udid,item:`${plan.item.key}:verified-before-delete`,files:plan.files })
      deps.time?.('last checks and record', performance.now() - at)
      deps.progress('deleting', plan.item.files[0]?.name ?? plan.item.key)
      at = performance.now()
      const removed = await deps.remove(udid, plan.files.map((file,i) => ({object:plan.objects[i]!,sha256:file.sha256,bytes:file.size,destination:file.destination})), deps.signal)
      deps.time?.('compare and delete', performance.now() - at)
      const complete = plan.objects.every(o => removed.deleted.has(o.objectId))
      if (!complete) throw new Error([...removed.failed.values()].join('; ') || 'Windows could not confirm deletion of every component. Some may already have been deleted; all saved copies remain intact.')
      result.deleted++
      try { await logDeletion(log, {at:new Date().toISOString(),phone:udid,item:`${plan.item.key}:deleted`,files:plan.files}) }
      catch (e) { result.reasons.push({item:plan.item.key,reason:`Deletion was confirmed, but its final audit entry failed: ${(e as Error).message}`}) }
    } catch (e) { keep(plan.item, (e as Error).message) }
  }
  return result
}
