// Read-only. How long the synchronous parts of "delete after save" block the
// main thread on a real vault and phone library: reading the phone's Photos
// database, and the per-item checks against the vault's copies.
//
//   npx tsx scripts/bench-cleanup-stalls.ts <vault root> <Photos.sqlite copy> [items=2164]
import fs from 'node:fs'
import path from 'node:path'
import Database from 'better-sqlite3'
import { readPhoneLibrary } from '../src/gallery/phone-library.ts'

const [root, photos, itemsArg = '2164'] = process.argv.slice(2)
if (!root || !photos) throw new Error('Usage: npx tsx scripts/bench-cleanup-stalls.ts <vault root> <Photos.sqlite copy> [items]')

let t = performance.now()
const library = readPhoneLibrary(photos, () => true)
console.log(`readPhoneLibrary: ${library.assets.length} assets in ${(performance.now() - t).toFixed(0)} ms (synchronous; runs twice per delete-after-save)`)

const db = new Database(path.join(root, '.vault', 'library.db'), { readonly: true, fileMustExist: true })
const media = root
const rows = db.prepare(`SELECT f.path, f.bytes, a.id FROM file f JOIN asset a ON a.id = f.asset_id WHERE a.source_uuid IS NOT NULL AND a.source_uuid NOT LIKE 'disk:%' ORDER BY a.id DESC LIMIT ?`).all(Number(itemsArg) * 2) as { path: string; bytes: number; id: number }[]

// The same calls checkForDeletion and safeSavedPath make, per saved file.
let worst = 0
let calls = 0
const timed = <T>(f: () => T): T => { const s = performance.now(); try { return f() } finally { const ms = performance.now() - s; calls++; if (ms > worst) worst = ms } }
t = performance.now()
const realRoot = timed(() => fs.realpathSync(media))
let n = 0
const missing: string[] = []
for (const r of rows) {
  db.prepare('SELECT source_uuid FROM asset WHERE id = ?').get(r.id)
  db.prepare('SELECT path, sha256, bytes, verify_level, encrypted_path FROM file WHERE asset_id = ?').all(r.id)
  if (!timed(() => fs.existsSync(path.join(media, ...r.path.split('/'))))) { missing.push(r.path); continue }
  timed(() => fs.realpathSync(media))
  let current = realRoot
  for (const part of r.path.split('/')) { current = path.join(current, part); timed(() => fs.lstatSync(current, { throwIfNoEntry: false })) }
  timed(() => fs.realpathSync(current))
  timed(() => fs.statSync(current, { throwIfNoEntry: false }))
  n++
}
const ms = performance.now() - t
if (missing.length) console.log(`missing from the vault: ${missing.length}, e.g. ${missing.slice(0, 5).join(', ')}`)
console.log(`vault checks: ${n} files, ${calls} synchronous file calls in ${(ms / 1000).toFixed(2)} s, slowest single call ${worst.toFixed(0)} ms`)
db.close()
