'use strict'
const { setTimeout: sleep } = require('node:timers/promises')

const defaultTopic = '/m3tering/1/actions/raw'

function decodeBatch(message, topic) {
  if (message?.contentTopic !== topic || typeof message.payload !== 'string') return []
  // Eight bytes for one meter ID, followed by up to 100 signed 72-byte actions.
  if (message.payload.length > 9612) return []
  const bytes = Buffer.from(message.payload, 'base64')
  if (bytes.toString('base64') !== message.payload || bytes.length < 80 || (bytes.length - 8) % 72) return []
  const id = bytes.readBigUInt64BE()
  if (id > 0x3ffffffffn) return []
  const actions = []
  for (let offset = 8; offset < bytes.length; offset += 72) {
    actions.push({ m3ter_id: Number(id), message: bytes.toString('hex', offset, offset + 72) })
  }
  return actions
}

async function receiveWaku(url, topic, accept, state, signal, max = 1000) {
  if (!Number.isSafeInteger(max) || max < 1) throw new Error('Invalid Waku ingest batch limit')
  const request = async (path, options = {}) => {
    const response = await fetch(new URL(path, url), {
      ...options, signal: AbortSignal.any([signal, AbortSignal.timeout(10000)])
    })
    if (!response.ok) throw new Error('Waku edge API unavailable')
    return response
  }
  let refresh = 0
  let pending = []
  while (!signal.aborted) {
    try {
      if (Date.now() >= refresh) {
        const subscriptions = await (await request('/messaging/v1/subscriptions')).json()
        if (!subscriptions.includes(topic)) {
          await request('/messaging/v1/subscriptions', {
            method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify([topic])
          })
        }
        const health = await (await request('/health')).json()
        const ready = health.protocolsHealth?.some(p => p['Filter Client'] === 'READY')
        state.waku = ready ? 'subscribed' : 'waiting for filter peers'
        refresh = Date.now() + 15000
      }
      // Reading the edge event cache drains it. Finish the current page before polling again.
      if (!pending.length) pending = await (await request('/messaging/v1/events/received')).json()
      while (pending.length && !signal.aborted) {
        const actions = decodeBatch(pending[0]?.message, topic)
        for (let offset = 0; offset < actions.length; offset += max) {
          const batch = actions.slice(offset, offset + max)
          const { accepted, duplicates, discarded } = await accept(batch, 'waku')
          state.wakuLastIngest = {
            at: new Date().toISOString(), messageHash: pending[0].messageHash,
            meter: batch[0].m3ter_id, accepted, duplicates, discarded
          }
        }
        pending.shift()
      }
      await sleep(2000, undefined, {signal})
    } catch {
      if (signal.aborted) return
      state.waku = 'retrying'
      refresh = 0
      await sleep(5000, undefined, {signal}).catch(() => {})
    }
  }
}
module.exports = { defaultTopic, decodeBatch, receiveWaku }
