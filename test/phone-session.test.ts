import fs from 'node:fs'
import path from 'node:path'
import Database from 'better-sqlite3'
import sharp from 'sharp'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { FakeDevice } from '../src/device/fake-device.ts'
import type { DeviceSource } from '../src/device/types.ts'
import { toAppleSeconds } from '../src/gallery/phone-library.ts'
import { PhoneSession } from '../src/gallery/phone-session.ts'
import { scratch, type Scratch } from './helpers.ts'

/**
 * The phone drops an idle AFC connection by itself ("ended by the other
 * party") while USB and trust stay up. Found on an iPhone 16 Pro Max running
 * iOS 27: every grid tile after the drop came back empty and the phone still
 * showed as ready.
 */

let s: Scratch
const sessions: PhoneSession[] = []
beforeEach(() => (s = scratch()))
afterEach(async () => {
  // The session holds the database open, and Windows will not delete an open file.
  for (const x of sessions.splice(0)) await x.close()
  s.cleanup()
})

async function open(opts: Parameters<typeof PhoneSession.open>[0]) {
  const x = await PhoneSession.open(opts)
  sessions.push(x)
  return x
}

/** A connection to the fake phone that can be cut, like a real socket. */
class Link implements DeviceSource {
  dead = false
  disposed = false
  openNow = 0
  openMax = 0
  constructor(private readonly inner: FakeDevice) {}
  private check() {
    if (this.dead) throw new Error('This socket has been ended by the other party')
  }
  identity() {
    this.check()
    return this.inner.identity()
  }
  freeBytes() {
    this.check()
    return this.inner.freeBytes()
  }
  list(dir: string) {
    this.check()
    return this.inner.list(dir)
  }
  stat(p: string) {
    this.check()
    return this.inner.stat(p)
  }
  async open(p: string) {
    this.check()
    const h = await this.inner.open(p)
    this.openMax = Math.max(this.openMax, ++this.openNow)
    return {
      read: (n: number) => h.read(n),
      seek: (o: number) => h.seek(o),
      close: async () => {
        this.openNow--
        await h.close()
      },
    }
  }
  async dispose() {
    this.disposed = true
  }
}

async function phone(count = 2) {
  const root = s.deviceRoot
  fs.mkdirSync(path.join(root, 'PhotoData'), { recursive: true })
  const db = new Database(path.join(root, 'PhotoData', 'Photos.sqlite'))
  db.exec(`
    CREATE TABLE ZASSET (Z_PK INTEGER PRIMARY KEY, ZUUID TEXT, ZDIRECTORY TEXT, ZFILENAME TEXT,
      ZDATECREATED REAL, ZKIND INTEGER, ZKINDSUBTYPE INTEGER, ZFAVORITE INTEGER, ZHIDDEN INTEGER,
      ZTRASHEDSTATE INTEGER, ZVISIBILITYSTATE INTEGER, ZWIDTH INTEGER, ZHEIGHT INTEGER, ZDURATION REAL,
      ZLATITUDE REAL, ZLONGITUDE REAL, ZHASADJUSTMENTS INTEGER, ZAVALANCHEUUID TEXT);
    CREATE TABLE ZGENERICALBUM (Z_PK INTEGER PRIMARY KEY, ZUUID TEXT, ZTITLE TEXT, ZKIND INTEGER,
      ZTRASHEDSTATE INTEGER, Z_FOK_PARENTFOLDER INTEGER);
  `)
  const t = toAppleSeconds(Date.parse('2026-01-05T10:00:00Z'))
  const add = db.prepare(`INSERT INTO ZASSET VALUES (?, ?, 'DCIM/100APPLE', ?, ?, 0, 0, 0, 0, 0, 0, 640, 480, 0, -180, -180, 0, NULL)`)
  const names: string[] = []
  for (let i = 1; i <= count; i++) {
    const name = `IMG_${String(i).padStart(4, '0')}.HEIC`
    add.run(i, `U${i}`, name, t + i * 60)
    names.push(name)
  }
  db.close()

  const jpeg = await sharp({ create: { width: 64, height: 48, channels: 3, background: '#c33' } }).jpeg().toBuffer()
  for (const name of names) {
    fs.writeFileSync(path.join(root, 'DCIM', '100APPLE', name), Buffer.alloc(100))
    const dir = path.join(root, 'PhotoData', 'Thumbnails', 'V2', 'DCIM', '100APPLE', name)
    fs.mkdirSync(dir, { recursive: true })
    fs.writeFileSync(path.join(dir, '5005.JPG'), jpeg)
  }
  return new FakeDevice({ root })
}

const noHeic = { decode: async () => ({ width: 640, height: 480, data: Buffer.alloc(640 * 480 * 4, 255) }) }

describe('phone session', () => {
  it('shows recent iPhone items first without calling unchecked originals cloud-only', async () => {
    const fake = await phone()
    const dcim = path.join(s.deviceRoot, 'DCIM')
    for (const folder of ['101APPLE', '102APPLE', '103APPLE']) fs.mkdirSync(path.join(dcim, folder))
    fs.renameSync(path.join(dcim, '100APPLE', 'IMG_0002.HEIC'), path.join(dcim, '103APPLE', 'IMG_0002.HEIC'))
    const db = new Database(path.join(s.deviceRoot, 'PhotoData', 'Photos.sqlite'))
    db.prepare("UPDATE ZASSET SET ZDIRECTORY = 'DCIM/103APPLE' WHERE ZUUID = 'U2'").run()
    db.close()
    const session = await open({ device: fake, udid: 'U', name: 'Fake', cacheRoot: path.join(s.dir, 'cache'), heic: noHeic, progressive: true })
    expect(session.indexing).toBe(true)
    expect(session.items('library').map(a => a.key)).toEqual(['U2'])
    expect(session.asset('U2')?.cloud).toBe(false)
    expect(session.asset('U1')).toBeUndefined()
    await session.finishIndexing(() => {})
    expect(session.indexing).toBe(false)
    expect(session.items('library').map(a => [a.key, a.cloud])).toEqual([['U1', false], ['U2', false]])
    expect(session.itemPage('library', { fromEnd: 0, limit: 1 }).map(a => a.key)).toEqual(['U2'])
    expect(session.itemPage('library', { fromEnd: 1, limit: 1 }).map(a => a.key)).toEqual(['U1'])
    expect(session.itemPage('library', { fromEnd: 2, limit: 1 })).toEqual([])
  })

  // An iPhone 12 kept a camera dump, ispRegDump.bin, straight in /DCIM. The
  // phone answers "read error" to listing a file, and the library never loaded.
  for (const progressive of [true, false]) {
    it(`loads past a stray file in DCIM (progressive: ${progressive})`, async () => {
      const link = new Link(await phone())
      fs.writeFileSync(path.join(s.deviceRoot, 'DCIM', 'ispRegDump.bin'), Buffer.alloc(100))
      const list = link.list.bind(link)
      link.list = async (dir) => {
        if (dir.endsWith('.bin')) throw new Error('AFC READ_DIR failed: read error')
        return list(dir)
      }
      const session = await open({ device: link, udid: 'U', name: 'Fake', cacheRoot: path.join(s.dir, 'cache'), heic: noHeic, progressive })
      await session.finishIndexing(() => {})
      expect(session.indexError).toBe(false)
      expect(session.items('library').map((a) => [a.key, a.cloud])).toEqual([['U1', false], ['U2', false]])
    })
  }

  it('still fails when a real photo folder cannot be read, rather than leaving its photos out', async () => {
    const link = new Link(await phone())
    const list = link.list.bind(link)
    link.list = async (dir) => {
      if (dir === '/DCIM/100APPLE') throw new Error('AFC READ_DIR failed: read error')
      return list(dir)
    }
    await expect(open({ device: link, udid: 'U', name: 'Fake', cacheRoot: path.join(s.dir, 'cache'), heic: noHeic })).rejects.toThrow('read error')
  })

  it('builds grid thumbnails from the original instead of the tiny phone preview', async () => {
    const fake = await phone(1)
    const session = await open({ device: fake, udid: 'U', name: 'Fake', cacheRoot: path.join(s.dir, 'cache'), heic: noHeic })
    const file = await session.thumb('U1', 'sm')
    const m = await sharp(file!).metadata()
    expect([m.width, m.height]).toEqual([640, 480])
    const stats = await sharp(file!).stats()
    expect(stats.channels[1]!.mean).toBeGreaterThan(240)
    expect(await session.thumb('U1', 'lg')).toBeTruthy()
  })

  it('reloads the Photos database while the previous copy is still open', async () => {
    // Found on Windows: "Save and delete from iPhone" reloads before checking,
    // and deleting the open copy failed with EPERM.
    const fake = await phone(1)
    const cacheRoot = path.join(s.dir, 'cache')
    const session = await open({ device: fake, udid: 'U', name: 'Fake', cacheRoot, heic: noHeic })
    expect(session.extras('U1')).not.toBeUndefined()
    await session.load()
    await session.load()
    expect(session.library.assets.map((a) => a.key)).toEqual(['U1'])
    const dbDirs = fs.readdirSync(path.join(cacheRoot, 'U')).filter((n) => n.startsWith('db'))
    expect(dbDirs).toHaveLength(1)
  })

  it('reads the library again before a clean-up only when the phone changed its Photos database', async () => {
    const fake = await phone(1)
    const session = await open({ device: fake, udid: 'U', name: 'Fake', cacheRoot: path.join(s.dir, 'cache'), heic: noHeic })
    // Unchanged: no 200 MB copy.
    expect(await session.refresh()).toBe(false)
    expect(session.library.assets.map((a) => a.key)).toEqual(['U1'])
    // The phone took a photo while Theia was saving: read again, and it is there.
    const file = path.join(s.deviceRoot, 'PhotoData', 'Photos.sqlite')
    const db = new Database(file)
    db.prepare(`INSERT INTO ZASSET VALUES (2, 'U2', 'DCIM/100APPLE', 'IMG_0002.HEIC', ?, 0, 0, 0, 0, 0, 0, 640, 480, 0, -180, -180, 0, NULL)`)
      .run(toAppleSeconds(Date.parse('2026-01-05T11:00:00Z')))
    db.close()
    fs.writeFileSync(path.join(s.deviceRoot, 'DCIM', '100APPLE', 'IMG_0002.HEIC'), Buffer.alloc(100))
    const later = new Date(Date.now() + 5000)
    fs.utimesSync(file, later, later)
    expect(session.asset('U2')).toBeUndefined()
    expect(await session.refresh()).toBe(true)
    expect(session.asset('U2')).toBeDefined()
    expect(await session.refresh()).toBe(false)
  })

  it('always reads a library still loading in stages again', async () => {
    const fake = await phone()
    const dcim = path.join(s.deviceRoot, 'DCIM')
    for (const folder of ['101APPLE', '102APPLE', '103APPLE']) fs.mkdirSync(path.join(dcim, folder))
    // Only the newest folders are read at first; one of them holds a photo, so the rest wait.
    fs.renameSync(path.join(dcim, '100APPLE', 'IMG_0002.HEIC'), path.join(dcim, '103APPLE', 'IMG_0002.HEIC'))
    const db = new Database(path.join(s.deviceRoot, 'PhotoData', 'Photos.sqlite'))
    db.prepare("UPDATE ZASSET SET ZDIRECTORY = 'DCIM/103APPLE' WHERE ZUUID = 'U2'").run()
    db.close()
    const session = await open({ device: fake, udid: 'U', name: 'Fake', cacheRoot: path.join(s.dir, 'cache'), heic: noHeic, progressive: true })
    expect(session.indexing).toBe(true)
    expect(await session.refresh()).toBe(true)
  })

  it('reconnects when the phone drops the connection, and carries on', async () => {
    const fake = await phone()
    const first = new Link(fake)
    const links: Link[] = [first]
    const session = await open({
      device: first,
      udid: 'U',
      name: 'Fake',
      cacheRoot: path.join(s.dir, 'cache'),
      heic: noHeic,
      reconnect: async () => {
        const l = new Link(fake)
        links.push(l)
        return l
      },
    })

    expect(await session.thumb('U1', 'sm')).toBeTruthy()
    first.dead = true
    // The next tile is made on a fresh connection, and the dead one is let go.
    expect(await session.thumb('U2', 'sm')).toBeTruthy()
    expect(links).toHaveLength(2)
    expect(first.disposed).toBe(true)
  })

  it('reconnects once for many requests that fail together', async () => {
    const fake = await phone()
    const first = new Link(fake)
    let reconnects = 0
    const session = await open({
      device: first,
      udid: 'U',
      name: 'Fake',
      cacheRoot: path.join(s.dir, 'cache'),
      heic: noHeic,
      reconnect: async () => {
        reconnects++
        return new Link(fake)
      },
    })
    first.dead = true
    const got = await Promise.all([session.thumb('U1', 'sm'), session.thumb('U2', 'sm'), session.thumb('U1', 'ph')])
    expect(got.every(Boolean)).toBe(true)
    expect(reconnects).toBe(1)
  })

  it('keeps few files open at once, however many tiles are asked for', async () => {
    // iOS refuses a 241st open file on one connection, and the grid asks for
    // hundreds of tiles together.
    const fake = await phone(40)
    const link = new Link(fake)
    const session = await open({ device: link, udid: 'U', name: 'Fake', cacheRoot: path.join(s.dir, 'cache'), heic: noHeic })
    const asks = Array.from({ length: 40 }, (_, i) => session.thumb(`U${i + 1}`, 'sm'))
    expect((await Promise.all(asks)).every(Boolean)).toBe(true)
    expect(link.openMax).toBeLessThanOrEqual(8)
    expect(link.openNow).toBe(0)
  })

  it('shows the edited version when the phone has one', async () => {
    const fake = await phone(1)
    // Mark the photo edited and put the rendered edit beside it, as iOS does.
    const db = new Database(path.join(s.deviceRoot, 'PhotoData', 'Photos.sqlite'))
    db.prepare(`UPDATE ZASSET SET ZHASADJUSTMENTS = 1`).run()
    db.close()
    fs.writeFileSync(path.join(s.deviceRoot, 'DCIM', '100APPLE', 'IMG_E0001.JPG'), Buffer.from('edited'))
    const session = await open({ device: new Link(fake), udid: 'U', name: 'Fake', cacheRoot: path.join(s.dir, 'cache'), heic: noHeic })
    const shown = await session.display('U1')
    expect(shown?.name).toBe('IMG_E0001.JPG')
    expect(fs.readFileSync(shown!.path, 'utf8')).toBe('edited')
    expect(await session.original('U1')).not.toBe(shown!.path)
  })

  it('reports the phone lost when it cannot reconnect', async () => {
    const fake = await phone()
    const first = new Link(fake)
    let lost: string | null = null
    const session = await open({
      device: first,
      udid: 'U',
      name: 'Fake',
      cacheRoot: path.join(s.dir, 'cache'),
      heic: noHeic,
      reconnect: async () => {
        throw new Error('device is locked')
      },
      onLost: (e) => (lost = e.message),
    })
    first.dead = true
    await expect(session.thumb('U1', 'sm')).rejects.toThrow()
    expect(lost).toBe('device is locked')
  })
})
