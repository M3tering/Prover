'use strict'
const { test } = require('node:test')
const assert = require('node:assert/strict')
const { receiveStream } = require('../ingestion/streamr')

test('a transient failure retries the same Streamr message before the next and an ended subscription reopens', async () => {
  const abort = new AbortController()
  let sessions = 0, closed = 0
  const calls = [], delays = []
  const client = {
    async unsubscribe() { closed++ },
    async subscribe() {
      const session = ++sessions
      return {
        on() {},
        async *[Symbol.asyncIterator]() {
          for (const content of (session === 1 ? [1,2] : [3])) yield {content}
        }
      }
    }
  }
  await receiveStream(client, 'stream', async (value, source) => {
    assert.equal(source, 'streamr')
    calls.push(value)
    if (calls.length === 1) throw Error('temporary database failure')
    if (value === 3) abort.abort()
    return {accepted:1, duplicates:0, discarded:0}
  }, {}, abort.signal, async ms => { delays.push(ms) })
  assert.deepEqual(calls, [1,1,2,3])
  assert.deepEqual(delays, [1000,30000])
  assert.equal(closed,2)
})

test('direct subscription limits background traffic with or without a configured key', () => {
  const { streamrOptions } = require('../ingestion/streamr')
  const options = streamrOptions()
  assert.equal(options.metrics, false)
  assert.deepEqual(options.network.controlLayer, {websocketPortRange:null, maxConnections:16})
  assert.equal(options.auth, undefined)
  assert.deepEqual(streamrOptions('test-key'), {...options, auth:{privateKey:'test-key'}})
})

test('health counts delivered duplicates once after retry without exposing payloads', async () => {
  const abort = new AbortController()
  const state = {}
  let attempts = 0
  const client = {
    async unsubscribe() {},
    async subscribe() {
      return {
        on() {},
        async *[Symbol.asyncIterator]() {
          yield {content:'redacted'}
          abort.abort()
        }
      }
    }
  }
  await receiveStream(client,'id',async () => {
    if (++attempts === 1) throw Error()
    return {accepted:0, duplicates:2, discarded:1}
  },state,abort.signal,async () => {})
  assert.equal(state.streamrBatches,1)
  assert.equal(state.streamrActions,2)
  assert.equal(state.streamrLastBatch.duplicates,2)
  assert.ok(Date.parse(state.streamrLastBatch.at))
  assert.ok(!JSON.stringify(state).includes('redacted'))
})
