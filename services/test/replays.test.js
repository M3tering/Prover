'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const { ed25519 } = require('@noble/curves/ed25519')
const { ReplayCache } = require('../ingestion/replays')
const { ingest, decode } = require('../validation')

const secret = new Uint8Array(32).fill(56)
const key = Buffer.from(ed25519.getPublicKey(secret)).toString('hex')
function signed(total) {
  const b = Buffer.alloc(9)
  b.writeBigUInt64BE(BigInt(total), 1)
  return { m3ter_id: 7, message: b.toString('hex') + Buffer.from(ed25519.sign(b, secret)).toString('hex') }
}

test('one cold database read, then no reads or RPCs across transports for identical signed bytes', async () => {
  const batch = [signed(2n ** 63n), signed(2n ** 63n + 1n)]
  let reads = 0
  const db = { any: async (_, [ids, totals]) => {
    reads++
    assert.deepEqual(ids, [7, 7])
    assert.deepEqual(totals, ['9223372036854775808', '9223372036854775809'])
    return batch.map(decode)
  } }
  const offline = { rollup: 'parent', snapshot: async () => { throw Error('RPC offline') } }
  const cache = new ReplayCache()
  for (const transport of ['streamr', 'https', 'waku']) {
    const tailed = { ...batch[0], message: '0x' + batch[0].message.toUpperCase() + 'ff'.repeat(500) }
    assert.deepEqual(await ingest(db, offline, [...batch, tailed], transport, 3, cache),
      { accepted: 0, duplicates: 3, discarded: 0 })
  }
  assert.equal(reads, 1)
  await assert.rejects(ingest(db, offline, batch, 'https', 1, cache), /exceeds/)
  db.any = async () => []
  const a = batch[0]
  for (const changed of [{ ...a, m3ter_id: 8 }, signed(101), { ...a, message: a.message.slice(0,18)+'00'.repeat(64) }]) {
    await assert.rejects(ingest(db, offline, changed, 'https', 3, cache), /RPC offline/)
  }
  await assert.rejects(ingest(db, { ...offline, rollup: 'child' }, a, 'https', 3, cache), /RPC offline/)
})

test('commit failure cannot poison the cache and invalid copies never claim an account', async () => {
  let fail = true, reads = 0, snapshots = 0, inserts = 0
  const db = {
    any: async () => { reads++; return [] },
    tx: async fn => {
      await fn({ oneOrNone: async () => { inserts++; return { id: 1 } } })
      if (fail) throw Error('commit failed')
    }
  }
  const chain = { snapshot: async () => { snapshots++; return { meter: async () => ({ key, account: 0n }) } } }
  const cache = new ReplayCache(1)
  const send = items => ingest(db, chain, items, 'https', 1000, cache)
  const good = signed(4000)
  const bad = { ...good, message: good.message.slice(0, 18) + '00'.repeat(64) }
  await assert.rejects(send(good), /commit failed/)
  fail = false
  assert.deepEqual(await send([bad, good, good, bad]), { accepted: 1, duplicates: 1, discarded: 2 })
  assert.equal((await send(Array(1000).fill(good))).duplicates, 1000)
  assert.deepEqual([reads, snapshots, inserts], [2, 2, 2])
  await send(signed(5000))
  assert.equal(cache.entries.size, 1)
  db.any = async () => { throw Error('db offline') }
  await assert.rejects(send(good), /db offline/)
  await assert.rejects(ingest(db, chain, signed(5000), 'waku', 1, new ReplayCache()), /db offline/)
})

test('expired cache entries fall back to storage', async () => {
  const a = signed(3)
  const cache = new ReplayCache(1, 0)
  let reads = 0
  const db = { any: async () => { reads++; return [decode(a)] } }
  for (let i=0; i<2; i++) await ingest(db, {}, a, 'streamr', 1, cache)
  assert.equal(reads, 2)
})
