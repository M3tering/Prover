// Build the private trie witness and public constructor state from an Ethereum RPC.
// Candidate meter IDs come from an indexer. A missing occupied slot fails the guest's root check.
const fs = require('node:fs/promises')
const path = require('node:path')
const { AbiCoder, ZeroHash, concat, encodeRlp, getBytes,
  keccak256, toBeHex, toQuantity } = require('ethers')

const word = n => toBeHex(n, 32)
const scalar = n => BigInt(n) === 0n ? '0x' : toBeHex(BigInt(n))
const base = BigInt(keccak256(ZeroHash))
const mappingSlot = (key, slot) => keccak256(concat([word(key), word(slot)]))

function headerRlp(b) {
  const fields = [b.parentHash, b.sha3Uncles, b.miner, b.stateRoot, b.transactionsRoot,
    b.receiptsRoot, b.logsBloom, scalar(b.difficulty), scalar(b.number), scalar(b.gasLimit),
    scalar(b.gasUsed), scalar(b.timestamp), b.extraData, b.mixHash, b.nonce]
  for (const [name, integer] of [['baseFeePerGas', true], ['withdrawalsRoot'], ['blobGasUsed', true],
    ['excessBlobGas', true], ['parentBeaconBlockRoot'], ['requestsHash'], ['blockAccessListHash'], ['slotNumber', true]]) {
    if (b[name] != null) fields.push(integer ? scalar(b[name]) : b[name])
  }
  const header = encodeRlp(fields)
  if (keccak256(header) !== b.hash) throw Error('Unsupported or inconsistent block header')
  return header
}

const { Interface } = require('ethers')
const events = new Interface(['event KeyChanged(uint64 indexed id,bytes32 key)', 'event StateCommitted(bytes updates)'])
async function discover(rpc, parent, height) {
  // The supported parent has continuously deployed code since creation.
  let lo = 0, hi = height
  while (lo < hi) {
    const mid = Math.floor((lo + hi) / 2)
    if (await rpc.send('eth_getCode', [parent, toQuantity(mid)]) === '0x') lo = mid + 1
    else hi = mid
  }
  const ids = new Set()
  let span = 2000
  while (lo <= height) {
    const end = Math.min(height, lo + span - 1)
    let logs
    try {
      logs = await rpc.send('eth_getLogs', [{ address: parent, fromBlock: toQuantity(lo), toBlock: toQuantity(end),
        topics: [[events.getEvent('KeyChanged').topicHash, events.getEvent('StateCommitted').topicHash]] }])
    } catch (error) {
      if (span <= 1) throw error
      span = Math.max(1, Math.floor(span / 2))
      continue
    }
    for (const log of logs) {
      const event = events.parseLog(log)
      if (event.name === 'KeyChanged') ids.add(Number(event.args.id))
      else {
        const records = Buffer.from(getBytes(event.args.updates))
        if (records.length % 36) throw Error('Unsupported parent record format')
        for (let i = 0; i < records.length; i += 36) ids.add(4 * records.readUInt32BE(i))
      }
    }
    lo = end + 1
  }
  return [...ids]
}

async function snapshot(rpc, parent, b, candidates, output, chainId) {
    const tag = b.number
    const ids = candidates ?? await discover(rpc, parent, Number(BigInt(tag)))
    if (!Array.isArray(ids) || !ids.every(id => Number.isSafeInteger(id) && id >= 0 && id < 2 ** 34)) throw Error('Invalid meter IDs')
    const account = await rpc.send('eth_getProof', [parent, [], tag])
    const header = headerRlp(b)
    const storage = new Map()
    async function readSlots(keys) {
      const unique = [...new Set(keys)]
      for (let i = 0; i < unique.length; i += 16) {
        await Promise.all(unique.slice(i, i + 16).map(async key => {
          storage.set(key, BigInt(await rpc.send('eth_getStorageAt', [parent, key, tag])))
        }))
      }
    }
    const keySlots = ids.map(id => mappingSlot(id, 1))
    const indices = [...new Set(ids.map(id => Math.floor(id / 4)))].sort((a, b) => a - b)
    await readSlots([ZeroHash, word(2), ...indices.map(i => word(base + BigInt(i))), ...keySlots])
    await readSlots(keySlots.map(key => storage.get(key)).filter(key => key !== 0n).map(key => mappingSlot(key, 3)))
    const length = storage.get(ZeroHash)
    if (length > 2n ** 32n) throw Error('Unsupported parent words layout')
    const records = concat(indices.filter(i => BigInt(i) < length && storage.get(word(base + BigInt(i))) !== 0n)
      .map(i => concat([toBeHex(i, 4), word(storage.get(word(base + BigInt(i))))])))
    const slots = [...storage].filter(([, value]) => value !== 0n)
      .sort(([a], [b]) => a < b ? -1 : 1).map(([key, value]) => [key, scalar(value)])
    const witness = encodeRlp([header, parent, [scalar(account.nonce), scalar(account.balance),
      account.storageHash, account.codeHash], account.accountProof, slots])
    const publicValues = AbiCoder.defaultAbiCoder().encode(['address','bytes32','uint256','bytes32'],
      [parent, b.hash, length, keccak256(records)])
    await fs.mkdir(output, {recursive: true})
    await fs.writeFile(path.join(output, 'witness.rlp'), getBytes(witness))
    await fs.writeFile(path.join(output, 'snapshot.tmp'), JSON.stringify({
      chainId,
      parent, blockNumber: Number(BigInt(b.number)), blockHash: b.hash, length: Number(length), records, publicValues
    }, null, 2) + '\n')
    await fs.rename(path.join(output, 'snapshot.tmp'), path.join(output, 'snapshot.json'))
}
module.exports = { snapshot, discover, headerRlp }
