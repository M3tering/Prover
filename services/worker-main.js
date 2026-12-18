'use strict'
require('dotenv').config({ quiet: true })
const path = require('node:path')
const { JsonRpcProvider } = require('ethers')
const pgp = require('pg-promise')()
const { Chain } = require('./validation')
const { startWorker } = require('./proving/scheduler')
const { identity, withActive, batchRoot } = require('./fork/target.cjs')
const { advance } = require('./fork/deploy.cjs')

async function main() {
  const db = pgp(process.env.DATABASE_URL)
  const rpc = new JsonRpcProvider(process.env.RPC_URL)
  let worker,
    address,
    stopping = false
  async function refresh() {
    const row = await identity(db)
    if (row.switching) {
      const manifest = require(
        path.join(process.env.PROVER_RELEASE_DIR || '/opt/m3tering/release', 'fork-rollup.json')
      )
      await advance(db, rpc, manifest)
      return
    }
    if (address === row.rollup) return
    if (worker) await worker.stop()
    const chain = new Chain(process.env.RPC_URL, row.rollup, row.chain_id)
    await chain.snapshot()
    // Recheck identity under the shared lock for the whole scheduler tick.
    const guard = (job) => withActive(db, (current) => (current.rollup === row.rollup ? job() : undefined))
    worker = startWorker(db, chain, {}, undefined, guard, batchRoot(row))
    address = row.rollup
  }
  for (const signal of ['SIGTERM', 'SIGINT'])
    process.once(signal, () => {
      stopping = true
    })
  try {
    while (!stopping) {
      try {
        await refresh()
      } catch {
        console.error('Worker could not refresh its Rollup target; retrying')
      }
      await new Promise((resolve) => setTimeout(resolve, 3000))
    }
  } finally {
    if (worker) await worker.stop()
    rpc.destroy()
    pgp.end()
  }
}
main().catch(() => {
  console.error('Worker startup failed')
  process.exit(1)
})
