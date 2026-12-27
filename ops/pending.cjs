'use strict'

class QueueCheckError extends Error {}

async function inspect(db, chain, expected) {
  const identity = await db.one('SELECT chain_id,rollup FROM node_identity WHERE singleton')
  if (identity.chain_id !== String(expected.chainId) || identity.rollup.toLowerCase() !== expected.rollup.toLowerCase()) {
    throw new QueueCheckError('Database identity does not match the configured chain/Rollup')
  }
  const snapshot = await chain.snapshot()
  const ids = await db.any('SELECT DISTINCT m3ter_id FROM m3ter_payloads ORDER BY m3ter_id')
  const meters = []
  for (const row of ids) {
    const id = Number(row.m3ter_id)
    if (!Number.isSafeInteger(id) || id < 0 || id > 17179869183) throw new QueueCheckError('Invalid meter ID in database')
    const state = await snapshot.meter(id)
    // Include stored records regardless of the bookkeeping flag. A commit and DB
    // reconciliation can overlap this check; chain state determines inclusion.
    const rows = await db.any('SELECT energy,is_verified FROM m3ter_payloads WHERE m3ter_id=$1 AND energy>$2 ORDER BY energy DESC', [id, ((state.account + 1n) * 256n - 1n).toString()])
    if (rows.length) meters.push({
      meter: id, onchainMWh: (state.account * 256n).toString(), highestStoredMWh: rows[0].energy, pending: rows.length,
      markedVerifiedButUncommitted: rows.filter(r => r.is_verified).length
    })
  }
  return {
    checkedAt: new Date().toISOString(), chainId: String(expected.chainId), rollup: expected.rollup,
    blockNumber: Number(BigInt(snapshot.block.number)), blockHash: snapshot.block.hash,
    totalPending: meters.reduce((n,m) => n + m.pending, 0), meters
  }
}

function format(report) {
  const lines = [
    `Block ${report.blockNumber} | Rollup ${report.rollup} | ${report.totalPending} pending readings`,
    'Meter | On-chain mWh | Pending | Highest stored mWh'
  ]
  for (const m of report.meters) {
    lines.push(`${m.meter} | ${m.onchainMWh} | ${m.pending} | ${m.highestStoredMWh}`)
    if (m.markedVerifiedButUncommitted) lines.push(`WARNING: meter ${m.meter} has verified rows above chain state`)
  }
  return lines.join('\n')
}

async function main() {
  const args = process.argv.slice(2)
  if (args.includes('--help')) { console.log('Usage: ./node pending [--json]\nRead-only queue check against the configured Rollup.'); return }
  if (args.some(a => a !== '--json')) throw new QueueCheckError('Usage: ./node pending [--json]')
  for (const key of ['DATABASE_URL', 'RPC_URL', 'ROLLUP_ADDRESS', 'CHAIN_ID']) {
    if (!process.env[key]) throw new QueueCheckError(`Missing ${key}; run this through ./node pending`)
  }
  // ./node streams this file to Node in the API container, whose cwd is /app.
  const { Chain } = require('./validation')
  const pgp = require('pg-promise')()
  const db = pgp(process.env.DATABASE_URL)
  try {
    await require('./fork/target.cjs').withActive(db, async row => {
      const expected = { chainId: row.chain_id, rollup: row.rollup }
      const chain = new Chain(process.env.RPC_URL, expected.rollup, expected.chainId)
      const report = await db.tx(async tx => {
        await tx.none('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY')
        return inspect(tx, chain, expected)
      })
      console.log(args.includes('--json') ? JSON.stringify(report, null, 2) : format(report))
    })
  } finally { pgp.end() }
}

module.exports = { inspect, format, QueueCheckError }
if (!module.parent) main().catch(error => {
  console.error(`Queue check failed: ${error instanceof QueueCheckError ? error.message : 'database or Ethereum RPC check failed; verify configuration and retry'}`)
  process.exitCode = 1
})
