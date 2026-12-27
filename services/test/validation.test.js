const test = require('node:test')
const assert = require('node:assert/strict')
const { ed25519 } = require('@noble/curves/ed25519')
const { decode, authenticate, ingest } = require('../validation')
const { prepare, unresolved } = require('../proving/scheduler')
const fs = require('node:fs'), os = require('node:os'), path = require('node:path')
const secret = new Uint8Array(32).fill(42), key = Buffer.from(ed25519.getPublicKey(secret)).toString('hex')
function signed(id, total) {
  const message = Buffer.alloc(9); message.writeBigUInt64BE(BigInt(total), 1)
  return { m3ter_id: id, message: message.toString('hex') + Buffer.from(ed25519.sign(message, secret)).toString('hex') }
}
test('signed format, full uint64 capacity and independent transport metadata', () => {
  const max = (1n << 64n) - 1n
  const action = decode({...signed(22,max), energy:999})
  assert.equal(action.energy, max); authenticate(action,key)
  for(const item of [signed(-1,1),signed(17179869184,1),{m3ter_id:1,message:signed(1,1).message.slice(0,-2)},
    {m3ter_id:22,message:'01'+signed(22,max).message.slice(2)}]) assert.throws(()=>decode(item))
  for (const suffix of ['00'.repeat(500), 'garbage', 'f']) {
    assert.deepEqual(decode({m3ter_id:22,message:'0X'+signed(22,max).message+suffix}),action)
  }
  assert.throws(()=>authenticate({...action,message:'000000000000000001'},key))
  assert.throws(()=>authenticate(action,'00'.repeat(32)))
  assert.throws(()=>authenticate({...action,signature:'00'.repeat(64)},key))
})
test('invalid entries are discarded without DB writes; RPC failures remain retryable', async () => {
  let writes = 0
  const db = { any: async () => [], tx: async () => { writes++ } }
  const chain = { snapshot: async () => ({meter: async () => ({key,account:0n})}) }
  const bad = signed(23,1000); bad.message = bad.message.slice(0,18) + '00'.repeat(64)
  assert.deepEqual(await ingest(db,chain,[bad,{message:'bad'},null,signed(1,0)],'https'),{accepted:0,duplicates:0,discarded:4})
  assert.deepEqual(await ingest(db,{snapshot:async()=>({meter:async()=>({key,account:1n})})},[signed(22,1)],'https'),{accepted:0,duplicates:0,discarded:1})
  assert.deepEqual(await ingest(db,chain,[],'https'),{accepted:0,duplicates:0,discarded:0})
  const unavailable={snapshot:async()=>({meter:async id=>{if(id===23)throw Error('RPC unavailable');return {key,account:0n}}})}
  await assert.rejects(ingest(db,unavailable,[signed(22,1),signed(23,1)],'https'),/RPC unavailable/)
  assert.equal(writes,0)
})
test('only the highest valid total uses budget even after key rotation', async () => {
  const rows = [signed(1,9000),signed(1,5000),signed(1,1000),signed(2,7000)].map((a,i)=>({...decode(a),id:i+1}))
  rows[0].signature = '00'.repeat(64)
  const ready = [], waiting = []
  const tx = {
    any: async (_, [meter]) => rows.filter(r=>r.m3ter_id === meter),
    none: async (sql,args) => {
      if(sql.includes("SET queue_status='ready'")) ready.push(args[0])
      if(sql.includes("SET queue_status='waiting'")) waiting.push(args[0])
    }
  }
  const db = {any:async()=>[{m3ter_id:1},{m3ter_id:2}],tx:run=>run(tx)}
  const chain = {snapshot:async()=>({meter:async()=>({key,account:0n})})}
  assert.equal(await prepare(db,chain,2),2)
  assert.deepEqual(ready,[2,4]); assert.deepEqual(waiting,[1])
})
test('paid-attempt marker blocks fresh proving across restart until completion', () => {
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'prover-test-'));const dir=path.join(root,'batch');fs.mkdirSync(dir)
  assert.deepEqual(unresolved(root),[]);fs.writeFileSync(path.join(dir,'paid-attempt.json'),'{}')
  assert.deepEqual(unresolved(root),['batch']);fs.writeFileSync(path.join(dir,'complete.json'),'{}');assert.deepEqual(unresolved(root),[])
  fs.rmSync(root,{recursive:true})
})
test('shared account fixture matches Console and Solidity', () => {
  const v = require('../../fixtures/account.json')
  const action = decode({m3ter_id:7,message:v.message+v.signature})
  authenticate(action,v.key)
  assert.equal(action.energy.toString(),v.total)
})
module.exports={signed,key}
test('scheduler reduces only unpaid local-admission failures and stops once a paid marker exists', async () => {
  const { startWorker } = require('../proving/scheduler')
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'scheduler-test-'))
  const binary=path.join(root,'fake-host')
  fs.writeFileSync(binary,`#!/usr/bin/env node
const fs=require('fs'),path=require('path');const out=process.env.OUTPUT_DIR;
fs.writeFileSync(path.join(out,'actions'),process.env.MAX_ACTIONS);
// A 10,000-action ceiling produced a four-meter witness after gas admission.
if(process.env.MAX_ACTIONS==='10000')fs.writeFileSync(path.join(out,'input.json'),JSON.stringify({actions:{0:[],1:[],2:[],3:[]}}));
fs.writeFileSync(path.join(out,Number(process.env.MAX_ACTIONS)>1?'reduce-batch.json':'paid-attempt.json'),'{}');process.exit(1);
`,{mode:0o700})
  const saved={...process.env}
  Object.assign(process.env,{BATCH_DIR:path.join(root,'batches'),PROVER_BINARY:binary,PROVING_ENABLED:'true',PROVE_INTERVAL_SECONDS:'30',MAX_ACTIONS:'10000'})
  const worker=startWorker({any:async()=>[],one:async()=>({count:1})},{snapshot:async()=>({})},{})
  try {
    for(let i=0;i<100;i++){
      const dirs=fs.existsSync(path.join(root,'batches'))?fs.readdirSync(path.join(root,'batches')):[]
      if(dirs.some(d=>fs.existsSync(path.join(root,'batches',d,'paid-attempt.json'))))break
      await new Promise(r=>setTimeout(r,100))
    }
    const values=fs.readdirSync(path.join(root,'batches')).map(d=>Number(fs.readFileSync(path.join(root,'batches',d,'actions'),'utf8'))).sort((a,b)=>b-a)
    assert.deepEqual(values,[10000,2,1])
  } finally {await worker.stop();for(const k of Object.keys(process.env))if(!(k in saved))delete process.env[k];Object.assign(process.env,saved);fs.rmSync(root,{recursive:true})}
})

test('chain reads separate four raw accounts from the checkpoint and reject old layouts', async () => {
  const { Chain } = require('../validation')
  const chain = new Chain('', '0x1234', 1)
  chain.rpc = async method => method === 'eth_chainId' ? '0x1' : {hash:'0xabc'}
  const values = {FORMAT:0n,ACCOUNT_BITS:56n,ACCOUNT_UNIT_MWH:256n,wordCount:1n,words:(100n<<224n)|(199n<<168n)|1n,publicKey:key}
  chain.view = async name=>values[name]
  const snap = await chain.snapshot()
  assert.deepEqual(await snap.meter(3),{account:199n,checkpoint:100,key})
  assert.equal((await snap.meter(0)).account,1n)
  assert.equal((await snap.meter(4)).checkpoint,0)
  assert.equal((await ingest({any:async()=>[]},chain,signed(0,511),'https')).discarded,1)
  values.ACCOUNT_UNIT_MWH=1000n
  await assert.rejects(chain.snapshot(), /incompatible/)
  values.ACCOUNT_UNIT_MWH=256n
  values.ACCOUNT_BITS=64n
  await assert.rejects(chain.snapshot(), /incompatible/)
})
