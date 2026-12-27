'use strict'
const fs = require('node:fs/promises')
const path = require('node:path')
const { parseArgs } = require('node:util')
const { spawn } = require('node:child_process')
const { setTimeout: delay } = require('node:timers/promises')
const {
  AbiCoder,
  Contract,
  JsonRpcProvider,
  getAddress,
  getBytes,
  keccak256,
  ZeroAddress
} = require('ethers')
const { capture } = require('./snapshot.cjs')
const { identity } = require('./target.cjs')
const { stage, advance, fresh, preflight } = require('./deploy.cjs')

function runHost(mode) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.env.GENESIS_HOST, ['genesis-proof', mode], { stdio: 'inherit' })
    child.on('error', reject)
    child.on('exit', (code) =>
      code === 0
        ? resolve()
        : reject(
            Error(
              'Genesis processing failed; if the storage root is incomplete, use a new name with --ids or an archive FORK_RPC_URL'
            )
          )
    )
  })
}
async function follow(db, rpc, manifest, name) {
  for (;;) {
    const row = await db.one('SELECT status,child,tx_hash FROM rollup_forks WHERE name=$1', [name])
    if (row.status === 'failed') throw Error('Deployment failed or was replaced; the parent remains active')
    if (row.status === 'active') {
      console.log(JSON.stringify({ name, child: row.child, transaction: row.tx_hash, status: 'activated' }))
      return
    }
    await advance(db, rpc, manifest)
    await delay(12000)
  }
}
async function main() {
  const name = process.argv[2],
    out = process.env.FORK_OUTPUT
  const { values } = parseArgs({
    args: process.argv.slice(3),
    options: {
      block: { type: 'string' },
      ids: { type: 'string' },
      prove: { type: 'boolean' },
      broadcast: { type: 'boolean' }
    }
  })
  if (values.prove && values.broadcast) throw Error('Choose --prove or --broadcast')
  const manifest = JSON.parse(
    await fs.readFile(path.join(process.env.PROVER_RELEASE_DIR, 'fork-rollup.json'))
  )
  const pgp = require('pg-promise')(),
    db = pgp(process.env.DATABASE_URL)
  const rpc = new JsonRpcProvider(process.env.RPC_URL)
  const archive = process.env.FORK_RPC_URL ? new JsonRpcProvider(process.env.FORK_RPC_URL) : rpc
  try {
    const current = await identity(db)
    if ((await rpc.getNetwork()).chainId !== BigInt(current.chain_id)) throw Error('Wrong Ethereum network')
    const previous = await db.oneOrNone('SELECT name,child,tx_hash,status FROM rollup_forks WHERE name=$1', [
      name
    ])
    if (previous) {
      if (values.broadcast) return await follow(db, rpc, manifest, name)
      console.log(JSON.stringify(previous))
      return
    }
    const file = path.join(out, 'snapshot.json')
    let snap
    try {
      snap = JSON.parse(await fs.readFile(file))
    } catch (e) {
      if (e.code !== 'ENOENT') throw e
    }
    const requested = values.block === undefined ? undefined : BigInt(values.block)
    if (requested !== undefined && requested < 0n) throw Error('Invalid snapshot block')
    if (!snap) {
      if ((await archive.getNetwork()).chainId !== BigInt(current.chain_id))
        throw Error('Fork RPC is on a different chain')
      await capture(
        archive,
        getAddress(current.rollup),
        requested,
        values.ids ? JSON.parse(values.ids) : undefined,
        out,
        current.chain_id,
        () => db.map('SELECT DISTINCT m3ter_id FROM m3ter_payloads', [], (row) => Number(row.m3ter_id))
      )
      snap = JSON.parse(await fs.readFile(file))
    }
    if (
      snap.parent.toLowerCase() !== current.rollup ||
      snap.chainId !== current.chain_id ||
      (requested !== undefined && BigInt(snap.blockNumber) !== requested)
    )
      throw Error('Named snapshot belongs to another parent, chain or block; choose a different name')
    const expected = AbiCoder.defaultAbiCoder().encode(
      ['address', 'bytes32', 'uint256', 'bytes32'],
      [snap.parent, snap.blockHash, snap.length, keccak256(snap.records)]
    )
    if (snap.publicValues !== expected) throw Error('Constructor values differ from saved snapshot')
    await fresh(rpc, snap)
    console.log(
      `Fork ${name}: parent ${snap.parent}, block ${snap.blockNumber}, ${snap.length} words, ${getBytes(snap.records).length / 36} occupied`
    )
    if (!values.prove && !values.broadcast) {
      await runHost('check')
      return
    }
    const parent = new Contract(snap.parent, ['function ACCOUNT_UNIT_MWH() view returns (uint16)', 'function ACCOUNT_BITS() view returns (uint8)', 'function FORMAT() view returns (uint8)'], rpc)
    if (await parent.ACCOUNT_BITS() !== 56n || await parent.FORMAT() !== 0n || await parent.ACCOUNT_UNIT_MWH() !== 256n)
      throw Error('Incompatible parent Rollup layout')
    if ((await rpc.getBlock('finalized')).number < snap.blockNumber) {
      console.log('Waiting for snapshot block ' + snap.blockNumber + ' to finalize before requesting a proof')
      while ((await rpc.getBlock('finalized')).number < snap.blockNumber) {
        await fresh(rpc, snap)
        await delay(12000)
      }
    }
    await fresh(rpc, snap)
    const gateway = new Contract(
      manifest.verifier,
      ['function routes(bytes4) view returns(address,bool)'],
      rpc
    )
    const [verifier, frozen] = await gateway.routes('0x4388a21c')
    if (verifier === ZeroAddress || frozen) throw Error('SP1 Groth16 verifier route unavailable')
    if (values.broadcast) await preflight(rpc, manifest, snap, process.env)
    await runHost('prove') // verifies cached proofs and resumes an outstanding request
    if (!values.broadcast) {
      console.log('Verified proof and constructor state saved in ' + out)
      return
    }
    const proof = (await fs.readFile(path.join(out, 'proof.hex'), 'utf8')).trim()
    while (!(await stage(db, rpc, manifest, name, snap, proof))) await delay(3000)
    await follow(db, rpc, manifest, name)
  } finally {
    if (archive !== rpc) archive.destroy()
    rpc.destroy()
    pgp.end()
  }
}
main().catch((e) => {
  console.error('Fork stopped:', e.shortMessage || (e.code ? String(e.code) : e.message))
  process.exitCode = 1
})
