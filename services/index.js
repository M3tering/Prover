'use strict'
require('dotenv').config({ quiet: true })
const { defaultTopic, receiveWaku } = require('./ingestion/waku')
const { actionTransports } = require('./ingestion/transports')
const { createApp } = require('./ingestion/http')
const pgp = require('pg-promise')()
const { identity: target, withActive } = require('./fork/target.cjs')
const { ReplayCache } = require('./ingestion/replays')
const { Chain, ingest } = require('./validation')
const MigrationManager = require('./db/migration-manager')

async function main() {
  for (const key of ['DATABASE_URL', 'RPC_URL', 'ROLLUP_ADDRESS', 'CHAIN_ID']) {
    if (!process.env[key]) throw new Error(`Set ${key}`)
  }
  const transports = actionTransports()
  const db = pgp(process.env.DATABASE_URL)
  // A dedicated connection keeps the migration advisory lock on the same session.
  await db.task(async connection => new MigrationManager(connection, require('path').join(__dirname, 'db/migrations')).runMigrations())
  const identity = [String(process.env.CHAIN_ID), process.env.ROLLUP_ADDRESS.toLowerCase()]
  await db.none('INSERT INTO node_identity(singleton,chain_id,rollup,bootstrap_rollup) VALUES(true,$1,$2,$2) ON CONFLICT DO NOTHING', identity)
  const chainFor = address => new Chain(process.env.RPC_URL,address,identity[0])
  await chainFor((await target(db)).rollup).snapshot()
  const max = Number(process.env.MAX_BATCH_ACTIONS || 1000)
  if (!Number.isSafeInteger(max) || max < 1) throw new Error('MAX_BATCH_ACTIONS must be a positive integer')
  const replays = new ReplayCache()
  const active = new Set()
  const shutdown = new AbortController()
  let subscription, streamr, server
  const state = {
    replayHits: replays.hits,
    https: transports.port ? 'enabled' : 'disabled',
    streamr: transports.streamId ? 'connecting' : 'disabled',
    waku: transports.wakuUrl ? 'connecting' : 'disabled'
  }
  async function accept(items, source) {
    if (active.has(source)) { const e = new Error('ingestion busy; retry'); e.status = 429; throw e }
    active.add(source)
    try { return await withActive(db, row => ingest(db, chainFor(row.rollup), items, source, max, replays)) }
    finally { active.delete(source) }
  }
  const app = createApp(accept, async () => {
    const row = await target(db)
    return { status: row.switching ? 'switching' : 'ok', chainId: identity[0], rollup: row.rollup, ...state }
  }, Boolean(transports.port))
  const host = transports.port ? process.env.BIND_ADDRESS || '0.0.0.0' : '127.0.0.1'
  server = app.listen(Number(transports.port || 3000), host, () => console.log('Prover API listening'))
  // The proving worker runs in a separate container without a public listener.
  if (transports.streamId) {
    const { StreamrClient } = require('@streamr/sdk')
    streamr = new StreamrClient(process.env.STREAMR_PRIVATE_KEY ? { auth: { privateKey: process.env.STREAMR_PRIVATE_KEY } } : {})
    subscription = require('./ingestion/streamr').receiveStream(streamr, transports.streamId, accept, state, shutdown.signal)
  }
  const waku = transports.wakuUrl && receiveWaku(transports.wakuUrl,
    process.env.WAKU_CONTENT_TOPIC || defaultTopic, accept, state, shutdown.signal, max)
  const stop = async () => {
    shutdown.abort()
    await waku
    console.log('Stopping node')
    server.close()
    if (streamr) await streamr.destroy()
    await subscription
    pgp.end()
    process.exit(0)
  }
  process.on('SIGTERM', stop); process.on('SIGINT', stop)
}
main().catch(() => { console.error('Node startup failed; check configuration, database, chain and Rollup deployment'); process.exit(1) })
