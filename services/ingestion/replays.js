'use strict'

// A replacement at the same total supersedes the old signature, including
// when a key is later rotated back. Never suppress a different signature.
function accountCacheKey(action) {
  return action.m3ter_id + ':' + action.energy
}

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
    const id = accountCacheKey(action)
    if (this.entries.size >= this.limit && !this.entries.has(id)) {
      // Evict in chunks to avoid rescanning deleted slots for every insert.
      const oldest = this.entries.keys()
      for (let i = 0; i < Math.ceil(this.limit / 16); i++) this.entries.delete(oldest.next().value)
    }
    this.entries.set(id, { payload: key(action), expires: Date.now() + this.ttlMs })
  }

  async filter(db, chain, actions, counts) {
    this.scope(db, chain)
    const now = Date.now()
    const unseen = new Map()
    for (const action of actions) {
      const id = key(action)
      const hit = this.entries.get(accountCacheKey(action))
      if (hit && hit.expires > now && hit.payload === id) {
        this.hits.memory++
        counts.duplicates++
        continue
      }
      const prior = unseen.get(id)
      if (prior) prior.copies++
      else unseen.set(id, { ...action, copies: 1 })
    }
    if (!unseen.size) return []

    // One indexed lookup per distinct meter/total, in one DB round trip.
    // Inherited signatures have to be checked against the child's current key.
    const probes = [...new Map([...unseen.values()].map(a => [accountCacheKey(a), a])).values()]
    const stored = await db.any(`SELECT k.meter AS m3ter_id,k.energy,p.message,p.signature
      FROM unnest($1::bigint[], $2::numeric[]) AS k(meter,energy)
      CROSS JOIN LATERAL (
        SELECT message,signature FROM m3ter_payloads
        WHERE m3ter_id=k.meter AND energy=k.energy AND NOT is_verified AND inherited_from IS NULL
        LIMIT 1
      ) p`, [probes.map(a => a.m3ter_id), probes.map(a => a.energy.toString())])
    for (const row of stored) {
      const id = key(row)
      const action = unseen.get(id)
      if (!action || action.message !== row.message || action.signature !== row.signature ||
          action.energy !== BigInt(row.energy)) continue
      this.hits.database += action.copies
      counts.duplicates += action.copies
      this.remember(action)
      unseen.delete(id)
    }
    return [...unseen.values()]
  }
}
module.exports = { ReplayCache }
