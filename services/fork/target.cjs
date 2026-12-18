'use strict'
const path = require('node:path')
const lock = 72034392 // shared with the Rust submission host
const identitySQL = `SELECT *, EXISTS(SELECT 1 FROM rollup_forks WHERE status='pending') AS switching FROM node_identity WHERE singleton`
async function identity(db, env = process.env) {
  const row = await db.one(identitySQL)
  if (
    row.chain_id !== env.CHAIN_ID ||
    ![row.bootstrap_rollup, row.rollup].includes(env.ROLLUP_ADDRESS.toLowerCase())
  )
    throw Error('Database target mismatch')
  return row
}
async function withActive(db, work) {
  // Hold a session lock across chain reads and their associated queue writes.
  return db.task(async (session) => {
    await session.one('SELECT pg_advisory_lock_shared($1)', lock)
    try {
      const row = await identity(session)
      if (row.switching) {
        const e = Error('Fork deployment awaiting finality')
        e.status = 503
        throw e
      }
      return await work(row)
    } finally {
      await session.one('SELECT pg_advisory_unlock_shared($1)', lock)
    }
  })
}
async function exclusive(db, work) {
  return db.task(async (session) => {
    if (!(await session.one('SELECT pg_try_advisory_lock($1) AS ok', lock)).ok) return false
    try {
      await work(session)
      return true
    } finally {
      await session.one('SELECT pg_advisory_unlock($1)', lock)
    }
  })
}
function batchRoot(row) {
  const root = process.env.BATCH_DIR || '/data/batches'
  return row.bootstrap_rollup === row.rollup ? root : path.join(root, 'forks', row.rollup)
}
module.exports = { identity, withActive, exclusive, batchRoot }
