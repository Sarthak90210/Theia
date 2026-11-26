// Read-only. Pass the exact AFC UDID and the filenames to inspect; a bare number is a file size.
import { wpdInventory } from '../src/device/wpd.ts'
const [udid, ...args] = process.argv.slice(2)
const names = args.filter((a) => !/^\d+$/.test(a))
const sizes = args.filter((a) => /^\d+$/.test(a)).map(Number)
if (!udid || !names.length) throw new Error('Usage: npx tsx scripts/probe-wpd.ts UDID IMG_0001.HEIC [2733380]')
console.log(JSON.stringify(await wpdInventory(udid, names, sizes), null, 2))
