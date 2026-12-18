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
