// What blocks the main thread while saving many photos, and for how long.
// Saves `count` photo-sized files into a fresh vault in `dir` with the vault's
// synchronous mode as Theia sets it (FULL while "delete after save" is on),
// then saves them again, as already there. The stall recorder names each slow
// synchronous call; the tick gaps say how long the window would have waited.
//
//   npx tsx scripts/bench-save-stalls.ts <dir> [count=300] [kb=2500] [FULL|NORMAL]
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import sharp from 'sharp'
import { createVault } from '../src/vault/vault.ts'
import { saveToVault, type SaveItem } from '../src/vault/save.ts'
import { slowCalls, startStallRecorder } from '../app/main/stall-recorder.ts'

const [dir = path.join(process.cwd(), '.bench'), countArg = '300', kbArg = '2500', mode = 'FULL'] = process.argv.slice(2)
const count = Number(countArg)
const root = path.join(dir, `bench-${Date.now()}`)
fs.mkdirSync(dir, { recursive: true })
const logDir = fs.mkdtempSync(path.join(os.tmpdir(), 'save-stalls-'))
startStallRecorder(logDir)
const vault = createVault(root)
vault.db.pragma(`synchronous = ${mode}`)

// A real JPEG header so the save's checks accept it, then random bytes for size.
const head = await sharp({ create: { width: 64, height: 48, channels: 3, background: '#468' } }).jpeg().toBuffer()
const padding = Math.max(0, Number(kbArg) * 1024 - head.length)
const items: SaveItem[] = Array.from({ length: count }, (_, i) => {
  const body = Buffer.concat([head, crypto.randomBytes(padding)])
  return {
    key: `k${i}`, kind: 'photo', t: Date.UTC(2024, 0, 1) + i * 60_000, off: 0, w: 64, h: 48, dur: null, fav: false, edited: false,
    subtype: null, sourceUuid: `bench-${i}`, lat: null, lon: null, cloud: false,
    files: [{ name: `IMG_${i}.JPG`, role: 'master', mime: 'image/jpeg', size: body.length, sha256: null, read: async function* () { yield body } }],
  }
})
const albums = [{ uuid: 'album-1', name: 'Trip', keys: items.filter((_, i) => i % 3 === 0).map((it) => it.key) }]

let worst = 0
let total = 0
let last = performance.now()
const timer = setInterval(() => {
  const now = performance.now()
  const late = now - last - 5
  last = now
  if (late > 50) total += late
  worst = Math.max(worst, late)
}, 5)

async function pass(label: string) {
  worst = 0; total = 0
  const before = slowCalls().length
  const t0 = performance.now()
  const r = await saveToVault(vault, items, albums)
  const s = (performance.now() - t0) / 1000
  const calls = slowCalls().slice(before)
  const byKind = new Map<string, { n: number; ms: number; worst: number; at: string }>()
  for (const c of calls) {
    const what = c.what.replace(/ (F|C|D):\\.*$/, '').replace(/\?.*$/, '').slice(0, 90)
    const k = byKind.get(what) ?? { n: 0, ms: 0, worst: 0, at: c.stack.split(' < ')[0] ?? '' }
    k.n++; k.ms += c.ms; k.worst = Math.max(k.worst, c.ms)
    byKind.set(what, k)
  }
  console.log(`\n${label}: saved ${r.saved}, already there ${r.alreadyThere}, failed ${r.failed.length} in ${s.toFixed(1)} s`)
  console.log(`  longest block ${worst.toFixed(0)} ms · time blocked >50 ms: ${(total / 1000).toFixed(1)} s`)
  for (const [what, k] of [...byKind].sort((a, b) => b[1].ms - a[1].ms).slice(0, 8)) {
    console.log(`  ${k.n} × ${what}: ${(k.ms / 1000).toFixed(2)} s total, worst ${k.worst.toFixed(0)} ms  (${k.at})`)
  }
}

console.log(`${count} photos of ${kbArg} KB into ${root}, synchronous = ${mode}`)
await pass('new')
await pass('again (already there)')
clearInterval(timer)
vault.db.close()
fs.rmSync(root, { recursive: true, force: true })
fs.rmSync(logDir, { recursive: true, force: true })
