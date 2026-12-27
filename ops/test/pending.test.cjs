const test = require('node:test')
const assert = require('node:assert/strict')
const { inspect, format } = require('../pending.cjs')

function fixture() {
  const expected = {chainId:'11155111',rollup:'0x1234'}
  const db = {
    one: async () => ({chain_id:'11155111',rollup:'0x1234'}),
    any: async (sql,args) => {
      if (!args) return [{m3ter_id:'32'},{m3ter_id:'33'}]
      assert.equal(args[1], "2815")
      assert.match(sql,/energy>\$2/)
      assert.doesNotMatch(sql,/WHERE NOT is_verified/)
      return args[0] === 32 ? [] : [{energy:'18446744073709551615',is_verified:true},{energy:'14000',is_verified:false}]
    }
  }
  const chain = {snapshot:async()=>({block:{number:'0x20',hash:'0xabc'},meter:async()=>({account:10n})})}
  return {expected,db,chain}
}

test('reports chain-relative pending data, and reconciliation inconsistencies', async () => {
  const {expected,db,chain} = fixture()
  const r = await inspect(db,chain,expected)
  assert.equal(r.blockNumber,32)
  assert.equal(r.totalPending,2)
  assert.equal(r.meters.length,1)
  assert.equal(r.meters[0].markedVerifiedButUncommitted,1)
  assert.match(format(r),/33 \| 2560 \| 2 \| 18446744073709551615/)
  assert.match(format(r),/WARNING/)
})

test('wrong database identity and RPC outages cannot produce a successful report', async () => {
  const {expected,db,chain} = fixture()
  await assert.rejects(inspect(db,chain,{...expected,rollup:'0xabcd'}),/identity/)
  await assert.rejects(inspect(db,{snapshot:async()=>{throw Error('RPC unavailable')}},expected),/RPC unavailable/)
})

test('empty queue produces explicit zero counts without invented future gaps', async () => {
  const {expected,db,chain} = fixture()
  db.any=async()=>[]
  const r = await inspect(db,chain,expected)
  assert.equal(r.totalPending,0)
  assert.match(format(r),/0 pending/)
})
