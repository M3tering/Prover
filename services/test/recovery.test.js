'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { createHash } = require('node:crypto')
const { startWorker, unresolved, firstCheckAt } = require('../proving/scheduler')
const { failurePolicy } = require('../proving/sp1-recovery')

const publicValues = '0x' + 'ab'.repeat(32)
const failed = { fulfillmentStatus: 4, executionStatus: 2, error: 6,
  publicValuesHash: createHash('sha256').update(Buffer.from(publicValues.slice(2),'hex')).digest() }

test('only an executed proving failure for this statement permits replacement', () => {
  assert.equal(failurePolicy(failed, publicValues), 'replace')
  for (const change of [{error:1}, {executionStatus:3}, {publicValuesHash:undefined}, {fulfillmentStatus:6}]) {
    assert.equal(failurePolicy({...failed, ...change}, publicValues), 'review')
  }
  assert.equal(failurePolicy(failed, '0x' + 'cd'.repeat(32)), 'review')
  for (const fulfillmentStatus of [1,2,3]) {
    assert.equal(failurePolicy({...failed, fulfillmentStatus}, publicValues), 'recover')
  }
})

test('one replacement across restarts, including lost responses and a second prover failure', async t => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'recovery-'))
  const root = path.join(temp, 'batches'), original = path.join(root,'original')
  const child = path.join(original,'replacement')
  fs.mkdirSync(original,{recursive:true})
  const requestId = '0x' + '01'.repeat(32)
  function save(dir, file, value) { fs.writeFileSync(path.join(dir,file),JSON.stringify(value)) }
  save(original,'paid-attempt.json',{})
  save(original,'request.json',{request_id:requestId})
  save(original,'transition.json',{public_values:publicValues})
  save(original,'input.json',{actions:{32:[{message:'000000000100001234'}]}})
  const binary = path.join(temp,'host')
  fs.writeFileSync(binary, `#!/usr/bin/env node
const fs=require('fs'),p=require('path'),out=process.env.OUTPUT_DIR;
fs.appendFileSync(p.join(out,'calls'),process.argv[2]+'\\n');
if(process.argv[2]==='run')fs.writeFileSync(p.join(out,'paid-attempt.json'),'{}',{flag:'wx'});
process.exit(1)
`, {mode:0o700})
  const config = {BATCH_DIR:root,PROVING_ENABLED:'true',PROVER_BINARY:binary,PROVE_INTERVAL_SECONDS:'30'}
  const before = Object.fromEntries(Object.keys(config).map(k=>[k,process.env[k]]))
  Object.assign(process.env,config)
  t.after(()=>{for(const [k,v] of Object.entries(before)) { if(v===undefined)delete process.env[k];else process.env[k]=v }
    fs.rmSync(temp,{recursive:true,force:true})})
  const db = {any:async()=>[], one:async()=>({count:1})}
  const chain = {snapshot:async()=>({meter:async()=>({account:0n})})}
  async function boot(lookup,expected) {
    const state = {}
    const worker = startWorker(db,chain,state,lookup)
    try {
      for(let i=0;i<100 && !state.worker?.includes(expected);i++) await new Promise(r=>setTimeout(r,50))
      assert.ok(state.worker?.includes(expected),state.worker)
    } finally { await worker.stop() }
  }
  await boot(async()=>{throw Error('offline')}, 'retrying after error')
  assert.equal(fs.existsSync(child),false)
  await boot(async()=>failed, 'replacement needs recovery')
  await boot(async()=>failed, 'ambiguous paid request')
  save(child,'request.json',{request_id:'0x'+'02'.repeat(32)})
  save(child,'transition.json',{public_values:publicValues})
  await boot(async()=>failed, 'needs review')
  await boot(async()=>{throw Error('should use persisted decision')}, 'needs review')
  assert.equal(fs.readFileSync(path.join(child,'calls'),'utf8'),'run\n')
  assert.deepEqual(unresolved(root),['original'])
  save(child,'complete.json',{})
  assert.deepEqual(unresolved(root),[])
})

test('restart honors the completed batch interval while a paid attempt recovers promptly', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'prover-clock-'))
  t.after(() => fs.rmSync(root, {recursive:true, force:true}))
  const batch = path.join(root, 'batch')
  const replacement = path.join(batch, 'replacement')
  fs.mkdirSync(replacement, {recursive:true})
  const now = 1000000000
  assert.equal(firstCheckAt(root, 86400, now), now)
  fs.writeFileSync(path.join(batch, 'paid-attempt.json'), '{}')
  const done = path.join(replacement, 'complete.json')
  fs.writeFileSync(done, '{}')
  fs.utimesSync(done, now / 1000, now / 1000)
  assert.equal(firstCheckAt(root, 86400, now + 3600000), now + 86400000)
  fs.mkdirSync(path.join(root, 'unresolved'))
  fs.writeFileSync(path.join(root, 'unresolved', 'paid-attempt.json'), '{}')
  assert.equal(firstCheckAt(root, 86400, now), now)
})

test('a finalized direct update supersedes an unsubmitted proof for the same word', async t => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(),'register-race-'))
  const root = path.join(temp,'batches'), batch = path.join(root,'original')
  fs.mkdirSync(batch,{recursive:true})
  const save = (name, value) => fs.writeFileSync(path.join(batch,name),JSON.stringify(value))
  save('paid-attempt.json',{})
  save('proof.bin',{})
  save('input.json',{keys:{0:['0xa']}})
  save('transition.json',{updates:[{slot:0,old:'0x0',new:'0x1'}]})
  const before = process.env.PROVING_ENABLED, oldDir = process.env.BATCH_DIR; process.env.BATCH_DIR=root
  process.env.PROVING_ENABLED='true'
  const chain={snapshot:async()=>({block:{hash:'0xabc'},meter:async()=>({key:'0xa',account:2n})})}
  const worker=startWorker({},chain,{},undefined,undefined,root)
  t.after(async()=>{
    await worker.stop()
    if(oldDir===undefined) delete process.env.BATCH_DIR; else process.env.BATCH_DIR=oldDir
    if(before===undefined) delete process.env.PROVING_ENABLED
    else process.env.PROVING_ENABLED=before
    fs.rmSync(temp,{recursive:true,force:true})
  })
  for(let i=0;i<100 && unresolved(root).length;i++) await new Promise(resolve=>setTimeout(resolve,50))
  assert.deepEqual(unresolved(root),[])
  assert.equal(JSON.parse(fs.readFileSync(path.join(batch,'superseded.json'))).id,0)
})
