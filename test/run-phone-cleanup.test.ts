import fs from 'node:fs'
import path from 'node:path'
import sharp from 'sharp'
import {afterEach,beforeEach,describe,expect,it,vi} from 'vitest'
import {FakeDevice} from '../src/device/fake-device.ts'
import {createVault,type OpenVault} from '../src/vault/vault.ts'
import {saveToVault,type SaveItem} from '../src/vault/save.ts'
import {cleanupSavedPhone,type CleanupDeps} from '../src/gallery/run-phone-cleanup.ts'
import {scratch,putOnDevice,type Scratch} from './helpers.ts'

let s:Scratch, v:OpenVault
beforeEach(()=>{s=scratch();v=createVault(path.join(s.dir,'V'))})
afterEach(()=>{v.db.close();s.cleanup()})

async function fixture() {
  const bytes=await sharp({create:{width:32,height:24,channels:3,background:'#345678'}}).jpeg().toBuffer()
  const p=putOnDevice(s,'IMG_0001.JPG',bytes)
  const device=new FakeDevice({root:s.deviceRoot})
  const st=await device.stat(p)
  const item:SaveItem={key:'U1',sourceUuid:'U1',kind:'photo',t:1,off:0,w:32,h:24,dur:null,fav:false,edited:false,subtype:null,lat:null,lon:null,cloud:false,
    files:[{name:'IMG_0001.JPG',role:'master',mime:'image/jpeg',size:bytes.length,sha256:null,sourcePath:p,sourceMtimeMs:st.mtimeMs,read:async function*(){yield bytes}}]}
  const saved=await saveToVault(v,[item],[])
  const row=v.db.prepare('SELECT sha256 FROM file').get() as {sha256:string}
  const object={objectId:'one',persistentId:'persistent-one',name:'IMG_0001.JPG',bytes:bytes.length,path:'\\Internal Storage\\IMG_0001.JPG',canDelete:true}
  // Like the phone: an accepted delete removes the file.
  const local=path.join(s.deviceRoot,...p.split('/'))
  const remove=vi.fn(async(_files:{object:{objectId:string}}[])=>{fs.rmSync(local,{force:true});return {requested:new Set(['one']),failed:new Map<string,string>()}})
  const confirm=vi.fn(async(objects:{objectId:string}[])=>new Set(objects.map(o=>o.objectId)))
  const deps:CleanupDeps={inventory:vi.fn(async()=>({deviceId:'device',serial:'serial',deleteSupported:true,objects:[object]})),
    hash:vi.fn(async()=>({object,bytes:bytes.length,sha256:row.sha256})),remove,confirm,
    paths:vi.fn(async()=>[p]),progress:vi.fn()}
  return {item,device,saved,object,deps,remove,confirm,p,local,bytes,sha256:row.sha256}
}

describe('verified iPhone cleanup orchestration',()=>{
  it('reads nothing ahead, and hands the driver delete the checksum recorded at save, then writes an audit',async()=>{
    const f=await fixture()
    const r=await cleanupSavedPhone(v,'phone',f.device,[f.item],f.saved.assets,f.deps)
    expect(r).toMatchObject({deleted:1,kept:0})
    // One object with that name and size: the delete compares its bytes, nothing before it.
    expect(f.deps.hash).not.toHaveBeenCalled()
    expect(f.remove).toHaveBeenCalledOnce()
    const row=v.db.prepare('SELECT path, sha256, bytes FROM file').get() as {path:string;sha256:string;bytes:number}
    const [files]=f.remove.mock.calls[0] as unknown as [{object:{objectId:string};sha256:string;bytes:number;destination:string}[]]
    expect(files).toHaveLength(1)
    expect(files[0]).toMatchObject({object:{objectId:'one'},sha256:row.sha256,bytes:row.bytes})
    expect(fs.realpathSync(files[0]!.destination)).toBe(fs.realpathSync(path.join(v.layout.media,...row.path.split('/'))))
    const log=fs.readFileSync(path.join(path.dirname(v.layout.db),'iphone-cleanup.jsonl'),'utf8')
    expect(log).toContain('verified-before-delete')
    expect(log).toContain('U1:deleted')
  })
  it('never deletes an item excluded from the successful save receipt',async()=>{
    const f=await fixture()
    const r=await cleanupSavedPhone(v,'phone',f.device,[f.item],{},f.deps)
    expect(r.kept).toBe(1);expect(f.remove).not.toHaveBeenCalled()
  })
  it('tells same-name, same-size Windows objects apart by their bytes',async()=>{
    const f=await fixture()
    const other={...f.object,objectId:'two',persistentId:'persistent-two',path:'\Internal Storage\Other\IMG_0001.JPG'}
    const sha=(v.db.prepare('SELECT sha256 FROM file').get() as {sha256:string}).sha256
    f.deps.inventory=async()=>({deviceId:'device',serial:'serial',deleteSupported:true,objects:[other,f.object]})
    f.deps.hash=vi.fn(async(object:typeof f.object)=>({object,bytes:object.bytes,sha256:object.objectId==='one'?sha:'0'.repeat(64)}))
    const r=await cleanupSavedPhone(v,'phone',f.device,[f.item],f.saved.assets,f.deps)
    expect(r).toMatchObject({deleted:1,kept:0});expect(f.deps.hash).toHaveBeenCalledTimes(2)
    const [files]=f.remove.mock.calls[0] as unknown as [{object:{objectId:string}}[]]
    expect(files.map(x=>x.object.objectId)).toEqual(['one'])
  })
  it('finds an original Windows shows under a name of its own, by its size and type',async()=>{
    const f=await fixture()
    // Apple's driver lists a photo from another app as QASB6955.JPEG, not IMG_3609.JPEG.
    const renamed={...f.object,name:'QASB6955.JPG',path:'\\Internal Storage\\202604_a\\QASB6955.JPG'}
    const inventory=vi.fn(async()=>({deviceId:'device',serial:'serial',deleteSupported:true,objects:[renamed]}))
    f.deps.inventory=inventory
    const r=await cleanupSavedPhone(v,'phone',f.device,[f.item],f.saved.assets,f.deps)
    expect(r).toMatchObject({deleted:1,kept:0})
    expect(inventory).toHaveBeenCalledWith(['IMG_0001.JPG'],[f.object.bytes],undefined)
    const [files]=f.remove.mock.calls[0] as unknown as [{object:{name:string}}[]]
    expect(files.map(x=>x.object.name)).toEqual(['QASB6955.JPG'])
  })
  it('keeps an item whose bytes were already in the vault from another source, and says so',async()=>{
    const f=await fixture()
    v.db.prepare(`UPDATE asset SET source_uuid = 'disk:earlier-import'`).run()
    const r=await cleanupSavedPhone(v,'phone',f.device,[f.item],f.saved.assets,f.deps)
    expect(r.kept).toBe(1);expect(f.remove).not.toHaveBeenCalled()
    expect(r.reasons[0]?.reason).toMatch(/already in the vault from an earlier import/)
  })
  it("hands over an object whose driver doesn't report it deletable, as Apple's never does",async()=>{
    const f=await fixture()
    f.deps.inventory=async()=>({deviceId:'device',serial:'serial',deleteSupported:true,objects:[{...f.object,canDelete:false}]})
    const r=await cleanupSavedPhone(v,'phone',f.device,[f.item],f.saved.assets,f.deps)
    expect(r).toMatchObject({deleted:1,kept:0});expect(f.remove).toHaveBeenCalledOnce()
  })
  it('says the iPhone is locked when Windows can see no files on it at all',async()=>{
    const f=await fixture()
    f.deps.inventory=async()=>({deviceId:'device',serial:'serial',deleteSupported:true,files:0,objects:[]})
    const r=await cleanupSavedPhone(v,'phone',f.device,[f.item],f.saved.assets,f.deps)
    expect(r.kept).toBe(1);expect(f.remove).not.toHaveBeenCalled()
    expect(r.reasons[0]?.reason).toMatch(/locks/)
    expect(r.reasons[0]?.reason).not.toMatch(/Keep Originals/)
  })
  it('keeps everything when the phone connection does not allow deleting at all',async()=>{
    const f=await fixture()
    f.deps.inventory=async()=>({deviceId:'device',serial:'serial',deleteSupported:false,objects:[f.object]})
    const r=await cleanupSavedPhone(v,'phone',f.device,[f.item],f.saved.assets,f.deps)
    expect(r.kept).toBe(1);expect(f.remove).not.toHaveBeenCalled()
  })
  it('keeps an original Windows only shows converted (a different size or type)',async()=>{
    const f=await fixture()
    f.deps.inventory=async()=>({deviceId:'device',serial:'serial',deleteSupported:true,objects:[
      {...f.object,bytes:f.object.bytes+517},{...f.object,objectId:'two',persistentId:'persistent-two',name:'IMG_0001.HEIC'}]})
    const r=await cleanupSavedPhone(v,'phone',f.device,[f.item],f.saved.assets,f.deps)
    expect(r.kept).toBe(1);expect(f.remove).not.toHaveBeenCalled()
  })
  it('refuses ambiguous same-name, same-byte Windows objects',async()=>{
    const f=await fixture()
    const duplicate={...f.object,objectId:'two',persistentId:'persistent-two'}
    f.deps.inventory=async()=>({deviceId:'device',serial:'serial',deleteSupported:true,objects:[f.object,duplicate]})
    f.deps.hash=async(object)=>({object,bytes:object.bytes,sha256:(v.db.prepare('SELECT sha256 FROM file').get() as {sha256:string}).sha256})
    const r=await cleanupSavedPhone(v,'phone',f.device,[f.item],f.saved.assets,f.deps)
    expect(r.kept).toBe(1);expect(f.remove).not.toHaveBeenCalled()
  })
  it('does not delete when cancellation arrives during verification',async()=>{
    const f=await fixture(),abort=new AbortController();f.deps.signal=abort.signal
    f.deps.paths=async()=>{abort.abort();return [f.p]}
    const r=await cleanupSavedPhone(v,'phone',f.device,[f.item],f.saved.assets,f.deps)
    expect(r.kept).toBe(1);expect(f.remove).not.toHaveBeenCalled()
  })
  it('checks for new companion files immediately before calling the driver',async()=>{
    const f=await fixture();let calls=0
    f.deps.paths=async()=>++calls===1?[f.p]:[f.p,'/DCIM/100APPLE/IMG_0001.AAE']
    const r=await cleanupSavedPhone(v,'phone',f.device,[f.item],f.saved.assets,f.deps)
    expect(r.kept).toBe(1);expect(f.remove).not.toHaveBeenCalled()
  })
  it('reports partial driver failure instead of claiming the item was deleted',async()=>{
    const f=await fixture();f.deps.remove=async()=>({requested:new Set<string>(),failed:new Map([['one','Driver refused']])})
    const r=await cleanupSavedPhone(v,'phone',f.device,[f.item],f.saved.assets,f.deps)
    expect(r).toMatchObject({deleted:0,kept:1});expect(r.reasons[0]?.reason).toContain('Driver refused')
  })
  it('confirms a batch with one listing and records the deletions together',async()=>{
    const f=await fixture()
    const r=await cleanupSavedPhone(v,'phone',f.device,[f.item],f.saved.assets,f.deps)
    expect(r).toMatchObject({deleted:1,kept:0})
    expect(f.confirm).toHaveBeenCalledOnce()
    expect((f.confirm.mock.calls[0]![0] as {objectId:string}[]).map(o=>o.objectId)).toEqual(['one'])
    // Before the delete the record is on disk; after confirmation the deletion is recorded.
    const lines=fs.readFileSync(path.join(path.dirname(v.layout.db),'iphone-cleanup.jsonl'),'utf8').trim().split('\n').map(l=>JSON.parse(l).item)
    expect(lines).toEqual(['U1:verified-before-delete','U1:deleted'])
  })
  it('does not count a delete Windows accepted while the photo is still listed',async()=>{
    const f=await fixture();f.deps.confirm=async()=>new Set()
    const r=await cleanupSavedPhone(v,'phone',f.device,[f.item],f.saved.assets,f.deps)
    expect(r).toMatchObject({deleted:0,kept:1});expect(r.reasons[0]?.reason).toMatch(/still listed/)
    const log=fs.readFileSync(path.join(path.dirname(v.layout.db),'iphone-cleanup.jsonl'),'utf8')
    expect(log).not.toContain('U1:deleted')
  })
  it('reports an unconfirmed outcome when the confirming listing fails',async()=>{
    const f=await fixture();f.deps.confirm=async()=>{throw new Error('The phone connection stopped.')}
    const r=await cleanupSavedPhone(v,'phone',f.device,[f.item],f.saved.assets,f.deps)
    expect(r).toMatchObject({deleted:0,kept:1});expect(r.reasons[0]?.reason).toMatch(/unconfirmed.*connection stopped/)
  })
  it('still confirms what Windows accepted when the run is cancelled during deletion',async()=>{
    const f=await fixture(),abort=new AbortController();f.deps.signal=abort.signal
    f.deps.remove=async()=>{abort.abort();fs.rmSync(f.local);return {requested:new Set(['one']),failed:new Map<string,string>()}}
    const r=await cleanupSavedPhone(v,'phone',f.device,[f.item],f.saved.assets,f.deps)
    expect(r).toMatchObject({deleted:1,kept:0});expect(f.confirm).toHaveBeenCalledOnce()
  })
  it('keeps a photo edited on the iPhone without asking Windows to delete it',async()=>{
    // Apple's driver reports success for these and leaves them on the phone.
    const f=await fixture()
    const r=await cleanupSavedPhone(v,'phone',f.device,[{...f.item,edited:true}],f.saved.assets,f.deps)
    expect(r).toMatchObject({deleted:0,kept:1});expect(r.reasons[0]?.reason).toMatch(/edited on the iPhone/)
    expect(f.remove).not.toHaveBeenCalled();expect(f.deps.inventory).not.toHaveBeenCalled()
  })
  it('does not count a delete Windows confirmed while the phone still has the file',async()=>{
    const f=await fixture()
    f.deps.remove=async()=>({requested:new Set(['one']),failed:new Map<string,string>()})
    const r=await cleanupSavedPhone(v,'phone',f.device,[f.item],f.saved.assets,f.deps)
    expect(r).toMatchObject({deleted:0,kept:1});expect(r.reasons[0]?.reason).toMatch(/iPhone still has it/)
    const log=fs.readFileSync(path.join(path.dirname(v.layout.db),'iphone-cleanup.jsonl'),'utf8')
    expect(log).not.toContain('U1:deleted')
  })
  it('gives the phone a moment to drop a deleted file before calling it still there',async()=>{
    const f=await fixture()
    f.deps.remove=async()=>{setTimeout(()=>fs.rmSync(f.local),300);return {requested:new Set(['one']),failed:new Map<string,string>()}}
    const r=await cleanupSavedPhone(v,'phone',f.device,[f.item],f.saved.assets,f.deps)
    expect(r).toMatchObject({deleted:1,kept:0})
  })
})
