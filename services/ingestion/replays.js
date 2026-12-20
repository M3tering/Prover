'use strict'

// One disposable cache per API process. No nonce alone can suppress a new action.
// Copy the canonical bytes to avoid retaining a publisher's entire envelope.
function key(action) {
  return action.m3ter_id + ':' + Buffer.from(action.message + action.signature, 'hex').toString('base64')
}

class ReplayCache {
  constructor(limit = 131072, ttlMs = 2 * 60 * 60 * 1000) {
    this.limit = limit
    this.ttlMs = ttlMs
    this.entries = new Map()
    this.hits = { memory: 0, database: 0 }
  }

  scope(db, chain) {
    if (this.db !== db || this.rollup !== chain.rollup || this.chainId !== chain.chainId) {
      this.entries.clear()
      this.db = db
      this.rollup = chain.rollup
      this.chainId = chain.chainId
    }
  }

  remember(action) {
    if (!this.limit) return
    const id = key(action)
    if (this.entries.size >= this.limit && !this.entries.has(id)) {
      // Evict in chunks to avoid rescanning deleted slots for every insert.
      const oldest = this.entries.keys()
      for (let i = 0; i < Math.ceil(this.limit / 16); i++) this.entries.delete(oldest.next().value)
    }
    this.entries.set(id, Date.now() + this.ttlMs)
  }

  async filter(db, chain, actions, counts) {
    this.scope(db, chain)
    const now = Date.now()
    const unseen = new Map()
    for (const action of actions) {
      const id = key(action)
      if (this.entries.get(id) > now) {
        this.hits.memory++
        counts.duplicates++
        continue
      }
      const prior = unseen.get(id)
      if (prior) prior.copies++
      else unseen.set(id, { ...action, copies: 1 })
    }
    if (!unseen.size) return []

    // One indexed lookup per distinct meter/nonce, in one DB round trip.
    // Inherited signatures have to be checked against the child's current key.
    const probes = [...new Map([...unseen.values()].map(a => [a.m3ter_id + ':' + a.nonce, a])).values()]
    const stored = await db.any(`SELECT k.meter AS m3ter_id,k.nonce,p.energy,p.message,p.signature
      FROM unnest($1::bigint[], $2::bigint[]) AS k(meter,nonce)
      CROSS JOIN LATERAL (
        SELECT energy,message,signature FROM m3ter_payloads
        WHERE m3ter_id=k.meter AND nonce=k.nonce AND NOT is_verified AND inherited_from IS NULL
        LIMIT 1
      ) p`, [probes.map(a => a.m3ter_id), probes.map(a => a.nonce)])
    for (const row of stored) {
      const id = key(row)
      const action = unseen.get(id)
      if (!action || action.message !== row.message || action.signature !== row.signature ||
          action.energy !== Number(row.energy) || action.nonce !== Number(row.nonce)) continue
      this.hits.database += action.copies
      counts.duplicates += action.copies
      this.remember(action)
      unseen.delete(id)
    }
    return [...unseen.values()]
  }
}
module.exports = { ReplayCache }
