const test = require('node:test'), assert = require('node:assert/strict')
const { ed25519 } = require('@noble/curves/ed25519')
const { ingest } = require('../validation')
const MigrationManager = require('../db/migration-manager')
test('PostgreSQL keeps only canonical validated actions despite mixed input and concurrent retries', {skip:!process.env.TEST_DATABASE_URL}, async()=>{
 const pgp=require('pg-promise')(), db=pgp(process.env.TEST_DATABASE_URL)
 try {
  await db.task(c=>new MigrationManager(c,require('path').join(__dirname,'../db/migrations')).runMigrations())
  assert.equal((await db.one("SELECT count(*)::int AS n FROM pg_constraint WHERE conrelid='m3ter_payloads'::regclass AND conname='account_range'")).n,1)
  assert.equal((await db.one("SELECT count(*)::int AS n FROM pg_indexes WHERE tablename='m3ter_payloads' AND indexname IN ('unique_meter_account','pending_accounts')")).n,2)
  await db.none('TRUNCATE m3ter_payloads')
  const secret=new Uint8Array(32).fill(45),key=Buffer.from(ed25519.getPublicKey(secret)).toString('hex')
  function action(n, signer = secret) {
    const b=Buffer.alloc(9); b.writeBigUInt64BE(BigInt(n),1)
    return {m3ter_id:7,message:b.toString('hex')+Buffer.from(ed25519.sign(b,signer)).toString('hex')}
  }
  const chain={snapshot:async()=>({meter:async()=>({key,account:0n})})}
  const results=await Promise.all([ingest(db,chain,[action(1000)],'https'),ingest(db,chain,[action(1000)],'streamr')])
  assert.equal(results.reduce((s,r)=>s+r.accepted,0),1)
  assert.equal(results.reduce((s,r)=>s+r.duplicates,0),1)
  assert.equal((await db.one('SELECT count(*)::integer AS n FROM m3ter_payloads')).n,1)
  const max=(1n<<64n)-1n
  const invalid=action(3000);invalid.message=invalid.message.slice(0,18)+'00'.repeat(64)
  const tailed={...action(3000),message:'0x'+action(3000).message+'extra bytes are ignored'}
  assert.deepEqual(await ingest(db,chain,[action(max),invalid,tailed,action(3000),null,{m3ter_id:7,message:'00'}],'streamr'),{accepted:2,duplicates:1,discarded:3})
  const rows=await db.any('SELECT energy,message,signature FROM m3ter_payloads ORDER BY energy')
  assert.deepEqual(rows.map(r=>BigInt(r.energy)),[1000n,3000n,max])
  for(const row of rows) assert.equal(row.message+row.signature,action(row.energy).message)
  const { ReplayCache } = require('../ingestion/replays')
  const cache = new ReplayCache()
  const send = (signer, reading) => ingest(db, {
    snapshot:async()=>({meter:async()=>({key:Buffer.from(ed25519.getPublicKey(signer)).toString('hex'),account:0n})})
  },reading,'waku',100,cache)
  const rotated = new Uint8Array(32).fill(46)
  assert.equal((await send(secret,action(max))).duplicates,1)
  assert.equal(cache.hits.database,1)
  assert.equal((await send(secret,action(max))).duplicates,1)
  assert.equal(cache.hits.memory,1)
  assert.equal((await send(rotated,action(max,rotated))).accepted,1)
  assert.equal((await send(secret,action(max))).accepted,1)
  assert.equal((await db.one('SELECT signature FROM m3ter_payloads WHERE energy=$1',max.toString())).signature,action(max).message.slice(18))
  const {prepare}=require('../proving/scheduler')
  assert.equal(await prepare(db,chain,10),1)
  assert.equal((await db.one("SELECT energy FROM m3ter_payloads WHERE queue_status='ready'")).energy,max.toString())
  const consumed={snapshot:async()=>({meter:async()=>({key,account:max/256n})})}
  assert.equal(await prepare(db,consumed,10),0)
  assert.equal((await db.one("SELECT count(*)::int AS n FROM m3ter_payloads WHERE NOT is_verified")).n,0)
  assert.equal((await ingest(db,consumed,[action(4)],'https')).discarded,1)
  // A DB outage must roll back the whole transaction.
  const failingDb={any:db.any.bind(db),tx:callback=>db.tx(tx=>callback({one:tx.one.bind(tx),oneOrNone:async(sql,args)=>{
   if(Number(args[1])===7000)throw Error('simulated database failure')
   return tx.oneOrNone(sql,args)
  }}))}
  await assert.rejects(ingest(failingDb,chain,[action(6000),action(7000)],'https'),/simulated database failure/)
  assert.equal((await db.one('SELECT count(*)::integer AS n FROM m3ter_payloads')).n,3)
 } finally {pgp.end()}
})

test('finalized 256 mWh counts retire covered rows and leave a skipped neighboring word eligible', {skip:!process.env.TEST_DATABASE_URL}, async()=>{
  const pgp=require('pg-promise')(), db=pgp(process.env.TEST_DATABASE_URL)
  try {
    await db.none('TRUNCATE m3ter_payloads')
    const {prepare}=require('../proving/scheduler')
    const secret=new Uint8Array(32).fill(46),key=Buffer.from(ed25519.getPublicKey(secret)).toString('hex')
    const account = new Map()
    const chain={snapshot:async()=>({meter:async id=>({key,account:account.get(id)??0n})})}
    const batch = [[0,255],[0,511],[4,512]].map(([m3ter_id,n])=>{
      const b=Buffer.alloc(9); b.writeBigUInt64BE(BigInt(n),1)
      return {m3ter_id,message:b.toString('hex')+Buffer.from(ed25519.sign(b,secret)).toString('hex')}
    })
    assert.deepEqual(await ingest(db,chain,batch,'https'),{accepted:2,duplicates:0,discarded:1})
    assert.equal(await prepare(db,chain),2)
    account.set(0,1n)
    assert.equal(await prepare(db,chain),1)
    assert.deepEqual(await db.any('SELECT energy,queue_status FROM m3ter_payloads ORDER BY energy'),[
      {energy:'511',queue_status:'consumed'}, {energy:'512',queue_status:'ready'}
    ])
  } finally {pgp.end()}
})
