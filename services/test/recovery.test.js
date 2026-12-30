'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { createHash } = require('node:crypto')
const { superseded, startWorker, unresolved, firstCheckAt } = require('../proving/scheduler')
const { failurePolicy } = require('../proving/sp1-recovery')

const domain = {anchor:{number:42,header:'0x1234'},rollup:'0x1234',chain_id:'0x1'}
const network = {rpc:async()=>({hash:require('ethers').keccak256('0x1234')}),rollup:domain.rollup,chainId:1}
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
  save(original,'transition.json',{public_values:publicValues,updates:[{slot:8,claims:'0x100001234'}]})
  save(original,'input.json',{...domain,keys:{8:['0xa']},actions:{32:[{message:'000000000100001234'}]}})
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
  const chain = {...network,snapshot:async()=>({block:{hash:'0xabc',number:45},meter:async()=>({account:0n,key:'0xa'})})}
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
  save(child,'input.json',JSON.parse(fs.readFileSync(path.join(original,'input.json'))))
  save(child,'transition.json',{public_values:publicValues,updates:[{slot:8,claims:'0x100001234'}]})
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

test('finalized coverage of every claim retires an unsubmitted proof', async t => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(),'account-race-'))
  const root = path.join(temp,'batches'), batch = path.join(root,'original')
  fs.mkdirSync(batch,{recursive:true})
  const save = (name, value) => fs.writeFileSync(path.join(batch,name),JSON.stringify(value))
  save('paid-attempt.json',{})
  save('proof.bin',{})
  save('input.json',{...domain,keys:{0:['0xa']}})
  save('transition.json',{updates:[{slot:0,claims:'0x1'}]})
  const before = process.env.PROVING_ENABLED, oldDir = process.env.BATCH_DIR; process.env.BATCH_DIR=root
  process.env.PROVING_ENABLED='true'
  const chain={...network,snapshot:async()=>({block:{hash:'0xabc',number:45},meter:async()=>({key:'0xa',account:2n})})}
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
  assert.equal(JSON.parse(fs.readFileSync(path.join(batch,'superseded.json'))).reason,'all claims covered at finality')
})

test('a rotation skips the whole word while other useful claims remain recoverable', async () => {
  const transition = {updates:[{slot:8,claims:String((7n << 168n) | 3n)}]}
  let checkpoint = 42, number = 43
  const chain = {...network,snapshot:async()=>({block:{hash:'0xabc',number},meter:async id=>
    ({account:id===32?9n:6n,checkpoint:id<36?checkpoint:0})})}
  assert.equal(await superseded(chain,domain,transition),undefined)
  checkpoint = 43
  assert.match((await superseded(chain,domain,transition)).reason,/checkpointed/)
  transition.updates.push({slot:9,claims:'9'})
  assert.equal(await superseded(chain,domain,transition),undefined)
  await assert.rejects(superseded({...chain,chainId:2},domain,transition),/domain/)
  assert.match((await superseded({...chain,rpc:async()=>({hash:'other'})},domain,transition)).reason,/replaced/)
  number=42+8191
  assert.match((await superseded(chain,domain,transition)).reason,/expired/)
})

test('partial coverage and signed transactions resume the original attempt', async t => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(),'merge-race-'))
  const root = path.join(temp,'batches'), batch = path.join(root,'original')
  const binary = path.join(temp,'host')
  fs.mkdirSync(batch,{recursive:true})
  fs.writeFileSync(binary, '#!/bin/sh\necho "$1" >> "$OUTPUT_DIR/calls"\n',{mode:0o700})
  const save = (name, value) => fs.writeFileSync(path.join(batch,name), JSON.stringify(value))
  save('paid-attempt.json',{})
  save('proof.bin',{})
  save('input.json',{...domain,keys:{0:['0xa','0xb']}})
  save('transition.json',{updates:[{slot:0,claims:'0x100000000000002'}]})
  const config = {BATCH_DIR:root,PROVING_ENABLED:'true',PROVER_BINARY:binary}
  const before = Object.fromEntries(Object.keys(config).map(k=>[k,process.env[k]]))
  Object.assign(process.env,config)
  t.after(()=>{
    for(const [k,v] of Object.entries(before)) { if(v===undefined)delete process.env[k];else process.env[k]=v }
    fs.rmSync(temp,{recursive:true,force:true})
  })
  for (const signed of [false,true]) {
    if (signed) save('transaction.json',{})
    const chain = {...network, snapshot:async()=>{
      assert.equal(signed,false)
      return {block:{hash:'0xabc',number:45},meter:async id=>({key:id?'0xb':'0xa',account:id?0n:5n})}
    }}
    const state = {}
    const worker = startWorker({},chain,state)
    try {
      for(let i=0;i<100 && state.worker!=='idle';i++) await new Promise(resolve=>setTimeout(resolve,50))
      assert.equal(state.worker,'idle')
    } finally { await worker.stop() }
  }
  assert.equal(fs.readFileSync(path.join(batch,'calls'),'utf8'),'recover\nrecover\n')
})
