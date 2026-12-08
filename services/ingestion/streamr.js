'use strict'
const { setTimeout: sleep } = require('node:timers/promises')
const { InvalidPayload } = require('../validation')

async function receiveStream(client, id, accept, state, signal, delay = sleep) {
  while (!signal.aborted) {
    let sub
    try {
      sub = await client.subscribe(id)
      sub.on('error', () => { state.streamr = 'error' })
      state.streamr = 'subscribed'
      // The SDK iterator feeds one message at a time, including during reconnect bursts.
      for await (const { content } of sub) {
        if (signal.aborted) break
        state.streamr = 'subscribed'
        for (let attempt = 0; attempt < 3; attempt++) {
          try {
            const result = await accept(content, 'streamr')
            console.log(`Streamr accepted ${result.accepted}, duplicates ${result.duplicates}, discarded ${result.discarded}`)
            break
          } catch (error) {
            if (error instanceof InvalidPayload || error.status === 413) {
              console.warn('Streamr batch exceeded an intake limit or was invalid')
              break
            }
            if (attempt === 2) console.warn('Streamr batch deferred until publisher rebroadcast')
            else await delay(1000 * (attempt + 1), undefined, { signal })
          }
        }
      }
    } catch {
      if (!signal.aborted) console.warn('Streamr subscription unavailable')
    } finally {
      if (sub) await client.unsubscribe(sub).catch(() => {})
    }
    if (!signal.aborted) {
      state.streamr = 'retrying'
      await delay(30000, undefined, { signal }).catch(() => {})
    }
  }
}

module.exports = { receiveStream }
