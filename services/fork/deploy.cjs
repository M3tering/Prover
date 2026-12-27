'use strict'
const {
  AbiCoder,
  ContractFactory,
  Interface,
  Transaction,
  Wallet,
  getCreateAddress,
  getAddress,
  getBytes,
  keccak256
} = require('ethers')
const { identity, exclusive, batchRoot } = require('./target.cjs')
const { unresolved } = require('../proving/scheduler')
const coder = AbiCoder.defaultAbiCoder()

function decodeAccounts(records) {
  const data = Buffer.from(getBytes(records)),
    meters = {}
  if (data.length % 36) throw Error('Invalid genesis records')
  for (let i = 0; i < data.length; i += 36) {
    const slot = data.readUInt32BE(i)
    for (let lane = 0; lane < 4; lane++) {
      // First four bytes of the word are the parent key checkpoint.
      const total = BigInt.asUintN(56, data.readBigUInt64BE(i + 7 + 7 * (3 - lane)))
      if (total) meters[4 * slot + lane] = total.toString()
    }
  }
  return meters
}
async function fresh(provider, snap) {
  const [block, head] = await Promise.all([provider.getBlock(snap.blockNumber), provider.getBlock('latest')])
  if (!block || block.hash !== snap.blockHash || head.number - block.number >= 8191)
    throw Error('Snapshot block expired or was reorganized; choose a fresh fork name and block')
  return head
}
async function budget(provider, head, address, gas, env) {
  const gasLimit = (gas * 110n + 99n) / 100n
  const cap = BigInt(env.TOTAL_GAS_BUDGET || 128000000)
  if (gasLimit > cap || gasLimit > head.gasLimit || (env.GAS_SCHEDULE === 'current' && gasLimit > BigInt(env.EXECUTION_GAS_BUDGET || 16777216)))
    throw Error('Fork exceeds deployment gas budget')
  const maxFeePerGas = BigInt(env.MAX_FEE_PER_GAS_WEI),
    maxPriorityFeePerGas = BigInt(env.MAX_PRIORITY_FEE_PER_GAS_WEI)
  if (head.baseFeePerGas == null || head.baseFeePerGas + maxPriorityFeePerGas > maxFeePerGas)
    throw Error('Deployment fee cap too low')
  if (
    (await provider.getBalance(address, 'pending')) <
    gasLimit * maxFeePerGas + BigInt(env.ETH_RESERVE_WEI || 0)
  )
    throw Error('Insufficient deployment ETH')
  return { gasLimit, maxFeePerGas, maxPriorityFeePerGas }
}
async function preflight(provider, manifest, snap, env) {
  const head = await fresh(provider, snap)
  const address = new Wallet(env.PRIVATE_KEY).address
  const factory = new ContractFactory(manifest.abi, manifest.bytecode)
  const tx = await factory.getDeployTransaction(
    snap.parent,
    snap.blockNumber,
    snap.length,
    snap.records,
    '0x' + 'ff'.repeat(512)
  )
  const gas = await provider.send('eth_estimateGas', [
    { from: address, data: tx.data },
    'latest',
    { [manifest.verifier]: { code: '0x00' } }
  ])
  await budget(provider, head, address, BigInt(gas) + BigInt(env.FIXED_EXECUTION_ALLOWANCE || 1500000), env)
}
async function sign(provider, manifest, snap, proof, env) {
  const wallet = new Wallet(env.PRIVATE_KEY, provider)
  const head = await fresh(provider, snap)
  const factory = new ContractFactory(manifest.abi, manifest.bytecode, wallet)
  const tx = await factory.getDeployTransaction(
    snap.parent,
    snap.blockNumber,
    snap.length,
    snap.records,
    proof
  )
  const gas = await provider.estimateGas({ ...tx, from: wallet.address })
  const fees = await budget(provider, head, wallet.address, gas, env)
  const nonce = await provider.getTransactionCount(wallet.address, 'pending')
  const raw = await wallet.signTransaction({ ...tx, nonce, type: 2, chainId: BigInt(snap.chainId), ...fees })
  return { raw, hash: keccak256(raw), child: getCreateAddress({ from: wallet.address, nonce }).toLowerCase() }
}
async function stage(db, provider, manifest, name, snap, proof) {
  const acquired = await exclusive(db, async (session) => {
    const current = await identity(session)
    if (current.switching || current.rollup !== snap.parent.toLowerCase())
      throw Error('Fork parent is no longer the available active target')
    if (unresolved(batchRoot(current)).length)
      throw Error('Resolve outstanding parent proof requests before switching')
    const tx = await sign(provider, manifest, snap, proof, process.env)
    // Commit the only raw transaction and mark the node switching BEFORE transmission.
    await session.none(
      `INSERT INTO rollup_forks(name,parent,child,tx_hash,signed_tx,block_hash,status)
      VALUES($1,$2,$3,$4,$5,$6,'pending')`,
      [name, current.rollup, tx.child, tx.hash, tx.raw, snap.blockHash]
    )
  })
  return acquired
}
async function advance(db, provider, manifest) {
  return exclusive(db, async (session) => {
    const current = await identity(session)
    if (!current.switching) return
    const f = await session.one("SELECT * FROM rollup_forks WHERE status='pending'")
    const tx = Transaction.from(f.signed_tx)
    if (
      f.parent !== current.rollup ||
      tx.chainId !== BigInt(current.chain_id) ||
      (await provider.getNetwork()).chainId !== tx.chainId ||
      tx.to !== null ||
      tx.hash !== f.tx_hash ||
      getCreateAddress({ from: tx.from, nonce: tx.nonce }).toLowerCase() !== f.child ||
      !tx.data.startsWith(manifest.bytecode)
    )
      throw Error('Fork journal mismatch')
    const [parent, height, , records] = coder.decode(
      ['address', 'uint256', 'uint256', 'bytes', 'bytes'],
      '0x' + tx.data.slice(manifest.bytecode.length)
    )
    if (parent.toLowerCase() !== f.parent) throw Error('Fork constructor parent mismatch')
    const receipt = await provider.getTransactionReceipt(f.tx_hash)
    const final = await provider.getBlock('finalized')
    if (!receipt) {
      if ((await provider.getTransactionCount(tx.from, final.number)) > tx.nonce) {
        // A missing receipt on a lagging RPC does not establish replacement.
        // Locate the finalized transaction that actually consumed this nonce.
        let lo = Number(height),
          hi = final.number
        while (lo < hi) {
          const mid = Math.floor((lo + hi) / 2)
          if ((await provider.getTransactionCount(tx.from, mid)) > tx.nonce) hi = mid
          else lo = mid + 1
        }
        const block = await provider.send('eth_getBlockByNumber', ['0x' + lo.toString(16), true])
        const included = block?.transactions.find(
          (t) => t.from.toLowerCase() === tx.from.toLowerCase() && BigInt(t.nonce) === BigInt(tx.nonce)
        )
        if (included && included.hash !== f.tx_hash) {
          await session.none("UPDATE rollup_forks SET status='failed' WHERE name=$1", [f.name])
        }
        return
      }
      if (!(await provider.getTransaction(f.tx_hash))) await provider.broadcastTransaction(f.signed_tx)
      return
    }
    if (
      receipt.blockNumber > final.number ||
      (await provider.getBlock(receipt.blockNumber))?.hash !== receipt.blockHash
    )
      return
    if (receipt.status === 0) {
      await session.none("UPDATE rollup_forks SET status='failed' WHERE name=$1", [f.name])
      return
    }
    const iface = new Interface(manifest.abi)
    if (
      receipt.contractAddress?.toLowerCase() !== f.child ||
      !receipt.logs.some((l) => {
        if (l.address.toLowerCase() !== f.child || l.topics[0] !== iface.getEvent('Forked').topicHash)
          return false
        const { args } = iface.parseLog(l)
        return (
          args.parent === getAddress(f.parent) &&
          args.blockNumber === height &&
          args.blockHash === f.block_hash
        )
      })
    )
      throw Error('Missing authenticated Forked receipt')
    const meters = decodeAccounts(records)
    await session.tx(async (t) => {
      // Retain every signed message. Readings beyond the fork point must be
      // validated again against keys their owners register on the child.
      await t.none(
        `UPDATE m3ter_payloads p SET is_verified = (trunc(energy / 1000) <= COALESCE(($1::jsonb ->> m3ter_id::text)::numeric,0)),
        queue_status = CASE WHEN trunc(energy / 1000) <= COALESCE(($1::jsonb ->> m3ter_id::text)::numeric,0) THEN 'consumed' ELSE 'pending' END,
        reason=NULL, checked_at=NULL, inherited_from=CASE
          WHEN trunc(energy / 1000) > COALESCE(($1::jsonb ->> m3ter_id::text)::numeric,0) THEN COALESCE(inherited_from,$2) END
        WHERE NOT (is_verified AND trunc(energy / 1000) <= COALESCE(($1::jsonb ->> m3ter_id::text)::numeric,0))`,
        [JSON.stringify(meters), f.parent]
      )
      await t.one('UPDATE node_identity SET rollup=$1 WHERE singleton AND rollup=$2 RETURNING rollup', [
        f.child,
        f.parent
      ])
      await t.one(
        "UPDATE rollup_forks SET status='active' WHERE name=$1 AND status='pending' RETURNING name",
        [f.name]
      )
    })
  })
}
module.exports = { decodeAccounts, fresh, preflight, stage, advance }
