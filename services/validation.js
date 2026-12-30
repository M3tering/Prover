'use strict'
const { ed25519 } = require('@noble/curves/ed25519')
const { ReplayCache } = require('./ingestion/replays')
const { Interface } = require('ethers')
const ACCOUNT_UNIT_MWH = 256n
const abi = new Interface([
  'function ACCOUNT_UNIT_MWH() view returns (uint16)',
  'function ACCOUNT_BITS() view returns (uint8)',
  'function FORMAT() view returns (uint8)',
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
  // Only the signed 9-byte message and its 64-byte signature enter validation/storage.
  // Ignore the suffix entirely, including data that is not hexadecimal.
  const raw = item.message
  const start = typeof raw === 'string' && raw.slice(0, 2).toLowerCase() === '0x' ? 2 : 0
  const packed = hex(typeof raw === 'string' ? raw.slice(start, start + 146) : raw, 73)
  const bytes = Buffer.from(packed, 'hex')
  if (bytes[0] !== 0) throw new InvalidPayload('unknown signed format')
  return { m3ter_id: item.m3ter_id, energy: bytes.readBigUInt64BE(1),
    message: packed.slice(0, 18), signature: packed.slice(18) }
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
    if (await this.view('FORMAT', [], tag) !== 0n || await this.view('ACCOUNT_BITS', [], tag) !== 56n ||
        await this.view('ACCOUNT_UNIT_MWH', [], tag) !== ACCOUNT_UNIT_MWH) throw new Error('incompatible Rollup format')
    const count = await this.view('wordCount', [], tag)
    const words = new Map(), keys = new Map()
    return { block, meter: async id => {
      const slot = Math.floor(id / 4)
      if (!words.has(slot)) words.set(slot, BigInt(slot) < count ? await this.view('words', [slot], tag) : 0n)
      if (!keys.has(id)) keys.set(id, await this.view('publicKey', [id], tag))
      // Internal comparisons against proof claims use raw counts, unlike the public mWh getter.
      const pair = words.get(slot) >> BigInt(56 * (id % 4))
      return { key: keys.get(id), account: BigInt.asUintN(56, pair), checkpoint: Number(words.get(slot) >> 224n) }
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
  const fresh = await replays.filter(db, chain, actions, counts)
  if (!fresh.length) return counts
  // RPC failures must remain retryable errors, not successful discards. Complete
  // chain validation before starting the DB transaction to avoid partial writes.
  const snapshot = await chain.snapshot()
  for (const action of fresh) {
    const state = await snapshot.meter(action.m3ter_id)
    if (action.energy / ACCOUNT_UNIT_MWH <= state.account) { counts.discarded += action.copies; continue }
    try { authenticate(action, state.key) }
    catch (error) { if (!(error instanceof InvalidPayload)) throw error; counts.discarded += action.copies; continue }
    valid.push({ ...action, key: state.key })
  }
  if (!valid.length) return counts
  // Acquire unique-index locks in a consistent order across concurrent requests.
  valid.sort((a,b) => a.m3ter_id - b.m3ter_id || (a.energy < b.energy ? -1 : a.energy > b.energy ? 1 : 0))
  const committed = []
  await db.tx(async tx => {
    for (const action of valid) {
      const row = await tx.oneOrNone(`INSERT INTO m3ter_payloads
        (m3ter_id,energy,message,signature,is_verified,source,queue_status)
        VALUES ($1,$2,$3,$4,false,$5,'pending') ON CONFLICT (m3ter_id,energy) DO NOTHING RETURNING id`,
      [action.m3ter_id, action.energy.toString(), action.message, action.signature, source])
      if (!row) {
        const prior = await tx.one('SELECT * FROM m3ter_payloads WHERE m3ter_id=$1 AND energy=$2 FOR UPDATE', [action.m3ter_id, action.energy.toString()])
        if (prior.message === action.message && prior.signature === action.signature) {
          counts.duplicates += action.copies
          if (!prior.is_verified && !prior.inherited_from) committed.push(action)
          continue
        }
        if (!prior.is_verified) {
          // A rotated key can authenticate the same account as the previous key.
          try { authenticate(prior, action.key); counts.duplicates += action.copies; continue }
          catch (error) { if (!(error instanceof InvalidPayload)) throw error }
          if (prior.inherited_from) await tx.none('INSERT INTO displaced_fork_payloads(parent,payload) SELECT inherited_from,to_jsonb(p) FROM m3ter_payloads p WHERE id=$1',prior.id)
          await tx.none(`UPDATE m3ter_payloads SET message=$2,signature=$3,source=$4,
            inherited_from=NULL,queue_status='pending',reason=NULL,checked_at=NULL,created_at=now() WHERE id=$1`,
            [prior.id,action.message,action.signature,source])
        } else {
          counts.discarded += action.copies
          continue
        }
      }
      counts.accepted++
      counts.duplicates += action.copies - 1
      committed.push(action)
    }
  })
  // Failed commits must remain retryable across all transports.
  for (const action of committed) replays.remember(action)
  return counts
}
module.exports = { ACCOUNT_UNIT_MWH, decode, authenticate, Chain, InvalidPayload, ingest }
