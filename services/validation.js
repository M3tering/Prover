'use strict'
const { ed25519 } = require('@noble/curves/ed25519')
const { ReplayCache } = require('./ingestion/replays')
const { Interface } = require('ethers')
const abi = new Interface([
  'function publicKey(uint64) view returns (bytes32)',
  'function words(uint256) view returns (uint256)',
  'function wordCount() view returns (uint256)'
])
class InvalidPayload extends Error {}
function hex(value, bytes) {
  if (typeof value !== 'string' || !new RegExp(`^(?:0x)?[a-fA-F0-9]{${bytes * 2}}$`).test(value)) {
    throw new InvalidPayload(`expected exactly ${bytes} bytes of hex`)
  }
  return value.replace(/^0x/, '').toLowerCase()
}
function decode(item) {
  if (!item || !Number.isSafeInteger(item.m3ter_id) || item.m3ter_id < 0 || item.m3ter_id > 17179869183) {
    throw new InvalidPayload('m3ter_id must be an integer in 0..17179869183')
  }
  // Only the signed 8-byte message and its 64-byte signature enter validation/storage.
  // Ignore the suffix entirely, including data that is not hexadecimal.
  const raw = item.message
  const start = typeof raw === 'string' && raw.slice(0, 2).toLowerCase() === '0x' ? 2 : 0
  const packed = hex(typeof raw === 'string' ? raw.slice(start, start + 144) : raw, 72)
  const bytes = Buffer.from(packed, 'hex')
  const nonce = bytes.readUInt32BE(0)
  if (nonce < 1 || nonce > 16777215) throw new InvalidPayload('nonce must be in 1..16777215')
  return { m3ter_id: item.m3ter_id, nonce, energy: bytes.readUInt32BE(4),
    message: packed.slice(0, 16), signature: packed.slice(16) }
}
function authenticate(action, key) {
  const raw = hex(key, 32)
  try {
    if (/^0+$/.test(raw) || !ed25519.verify(action.signature, action.message, raw, { zip215: false })) {
      throw new Error('signature')
    }
  } catch { throw new InvalidPayload(`invalid signature or unregistered key for meter ${action.m3ter_id}`) }
}
class Chain {
  constructor(url, rollup, chainId) { this.url = url; this.rollup = rollup; this.chainId = chainId }
  async rpc(method, params) {
    let response
    try {
      response = await fetch(this.url, { method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }), signal: AbortSignal.timeout(20000) })
    } catch { throw new Error('Ethereum RPC unavailable') }
    if (!response.ok) throw new Error('Ethereum RPC HTTP failure')
    const data = await response.json()
    if (data.error || data.result == null) throw new Error(`Ethereum RPC ${method} failed`)
    return data.result
  }
  async view(name, args, tag) {
    const result = await this.rpc('eth_call', [{ to: this.rollup, data: abi.encodeFunctionData(name, args) }, tag])
    return abi.decodeFunctionResult(name, result)[0]
  }
  async snapshot(finality = 'latest') {
    if (BigInt(await this.rpc('eth_chainId', [])) !== BigInt(this.chainId)) throw new Error('wrong Ethereum chain')
    const block = await this.rpc('eth_getBlockByNumber', [finality, false])
    const tag = { blockHash: block.hash, requireCanonical: true }
    const count = await this.view('wordCount', [], tag)
    const words = new Map(), keys = new Map()
    return { block, meter: async id => {
      const slot = Math.floor(id / 4)
      if (!words.has(slot)) words.set(slot, BigInt(slot) < count ? await this.view('words', [slot], tag) : 0n)
      if (!keys.has(id)) keys.set(id, await this.view('publicKey', [id], tag))
      const pair = words.get(slot) >> BigInt(64 * (id % 4))
      return { key: keys.get(id), account: pair & ((1n << 40n) - 1n), nonce: Number((pair >> 40n) & 0xffffffn) }
    } }
  }
}
async function ingest(db, chain, items, source, max = 1000, replays = new ReplayCache(0)) {
  const entries = Array.isArray(items) ? items : [items]
  if (entries.length > max) {
    const error = new Error(`batch exceeds ${max} actions`); error.status = 413; throw error
  }
  const counts = { accepted: 0, duplicates: 0, discarded: 0 }, actions = [], valid = []
  for (const item of entries) {
    try { actions.push(decode(item)) }
    catch (error) { if (!(error instanceof InvalidPayload)) throw error; counts.discarded++ }
  }
  if (!actions.length) return counts
  const fresh = await replays.filter(db, chain, actions, counts)
  if (!fresh.length) return counts
  // RPC failures must remain retryable errors, not successful discards. Complete
  // chain validation before starting the DB transaction to avoid partial writes.
  const snapshot = await chain.snapshot()
  for (const action of fresh) {
    const state = await snapshot.meter(action.m3ter_id)
    if (action.nonce <= state.nonce) { counts.discarded += action.copies; continue }
    try { authenticate(action, state.key) }
    catch (error) { if (!(error instanceof InvalidPayload)) throw error; counts.discarded += action.copies; continue }
    valid.push({ ...action, key: state.key })
  }
  if (!valid.length) return counts
  // Acquire unique-index locks in a consistent order across concurrent requests.
  // Stable sorting preserves first-valid-wins for conflicting entries in a batch.
  valid.sort((a,b) => a.m3ter_id - b.m3ter_id || a.nonce - b.nonce)
  const committed = []
  await db.tx(async tx => {
    for (const action of valid) {
      const row = await tx.oneOrNone(`INSERT INTO m3ter_payloads
        (m3ter_id,nonce,energy,message,signature,is_verified,source,queue_status)
        VALUES ($1,$2,$3,$4,$5,false,$6,'pending') ON CONFLICT (m3ter_id,nonce) DO NOTHING RETURNING id`,
      [action.m3ter_id, action.nonce, action.energy, action.message, action.signature, source])
      if (row) {
        counts.accepted++
        counts.duplicates += action.copies - 1
        committed.push(action)
      } else {
        const prior = await tx.one('SELECT * FROM m3ter_payloads WHERE m3ter_id=$1 AND nonce=$2 FOR UPDATE', [action.m3ter_id, action.nonce])
        if (prior.message === action.message && prior.signature === action.signature) counts.duplicates += action.copies
        else if (prior.inherited_from && !prior.is_verified) {
          // A retained parent signature must not reserve this nonce against
          // a different key registered on the child. Keep the displaced bytes.
          try { authenticate(prior, action.key); counts.discarded += action.copies; continue }
          catch (error) { if (!(error instanceof InvalidPayload)) throw error }
          await tx.none('INSERT INTO displaced_fork_payloads(parent,payload) SELECT inherited_from,to_jsonb(p) FROM m3ter_payloads p WHERE id=$1',prior.id)
          await tx.none(`UPDATE m3ter_payloads SET message=$2,signature=$3,energy=$4,source=$5,
            inherited_from=NULL,queue_status='pending',reason=NULL,checked_at=NULL,created_at=now() WHERE id=$1`,
            [prior.id,action.message,action.signature,action.energy,source])
          counts.accepted++
          counts.duplicates += action.copies - 1
          committed.push(action)
        } else counts.discarded += action.copies
      }
    }
  })
  // A rollback or failed COMMIT must never hide a retry.
  for (const action of committed) replays.remember(action)
  return counts
}
module.exports = { decode, authenticate, Chain, InvalidPayload, ingest }
