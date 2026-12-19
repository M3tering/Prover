'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const http = require('node:http')
const { once } = require('node:events')
const { defaultTopic, decodeBatch, receiveWaku } = require('../ingestion/waku')
const { decode } = require('../validation')

function envelope(id, count) {
  const b = Buffer.alloc(8 + 73 * count)
  b.writeBigUInt64BE(id)
  for (let i = 0; i < count; i++) b.writeBigUInt64BE(BigInt(i+1), 9 + 73*i)
  return {contentTopic: defaultTopic, payload:b.toString('base64')}
}
test('Waku v1 framing respects the topic, 34-bit meter ID, 73-byte actions and bound', () => {
  const a = decodeBatch(envelope(0x3ffffffffn, 100), defaultTopic)
  assert.equal(a.length, 100)
  assert.equal(decode(a[99]).energy, 100n)
  assert.equal(a[0].m3ter_id, 0x3ffffffff)
  for (const msg of [envelope(1n,0),envelope(1n,101),envelope(0x400000000n,1),
    {...envelope(1n,1),contentTopic:'other'}, {contentTopic:defaultTopic,payload:'!!!!'}]) {
    assert.deepEqual(decodeBatch(msg, defaultTopic), [])
  }
})
test('a drained Waku page survives a transient ingest failure and honors the node action limit', {timeout:14000}, async t => {
  const abort = new AbortController()
  let reads = 0, subscriptions = 0, calls = 0
  const server = http.createServer((req,res) => {
    res.setHeader('content-type','application/json')
    if (req.url.endsWith('/subscriptions')) {
      if(req.method === 'POST') subscriptions++
      res.end(JSON.stringify(subscriptions ? [defaultTopic] : []))
    } else if(req.url === '/health') res.end(JSON.stringify({protocolsHealth:[{'Filter Client':'READY'}]}))
    else { reads++; res.end(JSON.stringify([{messageHash:'0x'+'ab'.repeat(32),message:envelope(33n,2)}])) }
  })
  server.listen(0,'127.0.0.1'); await once(server,'listening')
  t.after(() => { abort.abort(); server.closeAllConnections(); server.close() })
  const received = [], state = {}
  await receiveWaku('http://127.0.0.1:'+server.address().port, defaultTopic, async (batch,source) => {
    assert.equal(source,'waku')
    if (++calls === 1) throw new Error('temporary database outage')
    received.push(decode(batch[0]).energy)
    if(received.length === 2) abort.abort()
    return {accepted:0, duplicates:1, discarded:0}
  }, state, abort.signal, 1)
  const {at,...last} = state.wakuLastIngest
  assert.ok(Number.isFinite(Date.parse(at)))
  assert.deepEqual(last,{messageHash:'0x'+'ab'.repeat(32),meter:33,accepted:0,duplicates:1,discarded:0})
  assert.deepEqual(received,[1n,2n])
  assert.equal(reads,1); assert.equal(subscriptions,1)
})
