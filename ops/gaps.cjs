'use strict'

class GapCheckError extends Error {}

function summarize(onchainNonce, nonces) {
  if (!Number.isSafeInteger(onchainNonce) || onchainNonce < 0 || onchainNonce > 16777215) {
    throw new GapCheckError('Invalid on-chain nonce')
  }
  for (const nonce of nonces) {
    if (!Number.isSafeInteger(nonce) || nonce < 1 || nonce > 16777215) {
      throw new GapCheckError('Invalid nonce in database')
    }
  }
  const pending = [...new Set(nonces)].filter(n => n > onchainNonce).sort((a,b) => a-b)
  let previous = onchainNonce
  const missingRanges = []
  for (const nonce of pending) {
    if (nonce > previous + 1) missingRanges.push({ from: previous + 1, to: nonce - 1 })
    previous = nonce
  }
  return {
    pending: pending.length,
    firstPending: pending[0] ?? null,
    highestPending: pending.at(-1) ?? null,
    missingRanges,
    missingCount: missingRanges.reduce((total, r) => total + r.to - r.from + 1, 0)
  }
}

async function inspect(db, chain, expected) {
  const identity = await db.one('SELECT chain_id,rollup FROM node_identity WHERE singleton')
  if (identity.chain_id !== String(expected.chainId) || identity.rollup.toLowerCase() !== expected.rollup.toLowerCase()) {
    throw new GapCheckError('Database identity does not match the configured chain/Rollup')
  }
  const snapshot = await chain.snapshot()
  const ids = await db.any('SELECT DISTINCT m3ter_id FROM m3ter_payloads ORDER BY m3ter_id')
  const meters = []
  for (const row of ids) {
    const id = Number(row.m3ter_id)
    if (!Number.isSafeInteger(id) || id < 0 || id > 17179869183) throw new GapCheckError('Invalid meter ID in database')
    const state = await snapshot.meter(id)
    // Include stored records regardless of the bookkeeping flag. A commit and DB
    // reconciliation can overlap this check; chain state determines inclusion.
    const rows = await db.any('SELECT nonce,is_verified FROM m3ter_payloads WHERE m3ter_id=$1 AND nonce>$2 ORDER BY nonce', [id, state.nonce])
    const summary = summarize(state.nonce, rows.map(r => Number(r.nonce)))
    if (summary.pending) meters.push({
      meter: id, onchainNonce: state.nonce, ...summary,
      markedVerifiedButUncommitted: rows.filter(r => r.is_verified).length
    })
  }
  return {
    checkedAt: new Date().toISOString(), chainId: String(expected.chainId), rollup: expected.rollup,
    blockNumber: Number(BigInt(snapshot.block.number)), blockHash: snapshot.block.hash,
    totalPending: meters.reduce((n,m) => n + m.pending, 0),
    totalMissing: meters.reduce((n,m) => n + m.missingCount, 0), meters
  }
}

function format(report) {
  const lines = [
    `Checked ${report.checkedAt} | chain ${report.chainId} | block ${report.blockNumber}`,
    `Rollup: ${report.rollup}`,
    report.totalMissing ? `${report.totalMissing} missing nonce(s); ${report.totalPending} stored actions awaiting on-chain inclusion.` : `No missing nonces. ${report.totalPending} pending action(s).`
  ]
  if (report.meters.length) {
    lines.push('', 'Meter | On-chain nonce | Pending | Received range | Missing nonce ranges')
    for (const m of report.meters) {
      const gaps = m.missingRanges.map(r => r.from === r.to ? String(r.from) : `${r.from}-${r.to}`).join(', ') || 'none'
      lines.push(`${m.meter} | ${m.onchainNonce} | ${m.pending} | ${m.firstPending}-${m.highestPending} | ${gaps}`)
      if (m.markedVerifiedButUncommitted) lines.push(`WARNING: meter ${m.meter} has ${m.markedVerifiedButUncommitted} records marked verified above its on-chain nonce; inspect reconciliation/reorg status.`)
    }
  }
  lines.push('', 'Ranges are inclusive and stop at the highest stored nonce for each meter.')
  return lines.join('\n')
}

async function main() {
  const args = process.argv.slice(2)
  if (args.includes('--help')) { console.log('Usage: ./node gaps [--json]\nRead-only nonce gap check against the configured Rollup.'); return }
  if (args.some(a => a !== '--json')) throw new GapCheckError('Usage: ./node gaps [--json]')
  for (const key of ['DATABASE_URL', 'RPC_URL', 'ROLLUP_ADDRESS', 'CHAIN_ID']) {
    if (!process.env[key]) throw new GapCheckError(`Missing ${key}; run this through ./node gaps`)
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

module.exports = { summarize, inspect, format, GapCheckError }
if (!module.parent) main().catch(error => {
  console.error(`Gap check failed: ${error instanceof GapCheckError ? error.message : 'database or Ethereum RPC check failed; verify configuration and retry'}`)
  process.exitCode = 1
})
