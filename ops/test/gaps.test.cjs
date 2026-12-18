const test = require('node:test')
const assert = require('node:assert/strict')
const { summarize, inspect, format } = require('../gaps.cjs')

test('detects leading and internal gaps, excluding consumed and duplicate records', () => {
  assert.deepEqual(summarize(10, [16, 9, 12, 12, 13, 17]), {
    pending: 4, firstPending: 12, highestPending: 17,
    missingRanges: [{from:11,to:11},{from:14,to:15}], missingCount: 3
  })
  assert.deepEqual(summarize(10, [1,9,10]), {pending:0,firstPending:null,highestPending:null,missingRanges:[],missingCount:0})
  assert.equal(summarize(16777214, [16777215]).missingCount, 0)
  assert.throws(() => summarize(0, [16777216]))
})

function fixture() {
  const expected = {chainId:'11155111',rollup:'0x1234'}
  const db = {
    one: async () => ({chain_id:'11155111',rollup:'0x1234'}),
    any: async (sql,args) => {
      if (!args) return [{m3ter_id:'32'},{m3ter_id:'33'}]
      assert.match(sql,/nonce>\$2/)
      assert.doesNotMatch(sql,/WHERE NOT is_verified/)
      return args[0] === 32 ? [] : [{nonce:'12',is_verified:true},{nonce:'14',is_verified:false}]
    }
  }
  const chain = {snapshot:async()=>({block:{number:'0x20',hash:'0xabc'},meter:async()=>({nonce:10})})}
  return {expected,db,chain}
}

test('reports chain-relative pending data, gap ranges and reconciliation inconsistencies', async () => {
  const {expected,db,chain} = fixture()
  const r = await inspect(db,chain,expected)
  assert.equal(r.blockNumber,32)
  assert.equal(r.totalPending,2)
  assert.equal(r.totalMissing,2)
  assert.equal(r.meters.length,1)
  assert.equal(r.meters[0].markedVerifiedButUncommitted,1)
  assert.deepEqual(r.meters[0].missingRanges,[{from:11,to:11},{from:13,to:13}])
  assert.match(format(r),/33 \| 10 \| 2 \| 12-14 \| 11, 13/)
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
  assert.equal(r.totalPending,0);assert.equal(r.totalMissing,0)
  assert.match(format(r),/No missing nonces\. 0 pending/)
})
