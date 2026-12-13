'use strict'
const fs = require('node:fs')
const path = require('node:path')
const { spawn } = require('node:child_process')
const { requestDetails, failurePolicy } = require('./sp1-recovery')
const { authenticate } = require('../validation')

// Refresh eligibility against one confirmed chain snapshot. A missing nonce waits;
// it cannot stall unrelated meters. Recheck invalidated signatures after rotation.
async function prepare(db, chain, limit = 10000) {
  const snapshot = await chain.snapshot('finalized')
  const rows = await db.any(`SELECT * FROM m3ter_payloads WHERE NOT is_verified
    ORDER BY checked_at NULLS FIRST,m3ter_id,nonce LIMIT $1`, [limit])
  rows.sort((a,b) => Number(a.m3ter_id) - Number(b.m3ter_id) || Number(a.nonce) - Number(b.nonce))
  const states = new Map()
  for (const row of rows) {
    const id = Number(row.m3ter_id)
    if (!states.has(id)) states.set(id, { ...await snapshot.meter(id), energy: 0n })
    const state = states.get(id)
    let status = 'waiting', reason = 'nonce gap', consumed = false
    if (Number(row.nonce) <= state.nonce && !state.advanced) { consumed = true; status = 'consumed'; reason = null }
    else {
      try {
        authenticate({ ...row, m3ter_id: id }, state.key)
        if (Number(row.nonce) === state.nonce + 1) {
          const energy = state.energy + BigInt(row.energy)
          if (state.account + energy / 1000n > (1n << 40n) - 1n) { status = 'waiting'; reason = 'account capacity exhausted' }
          else { status = 'ready'; reason = null; state.nonce++; state.energy = energy; state.advanced = true }
        }
      } catch { status = 'waiting'; reason = 'signature does not match current key' }
    }
    await db.none('UPDATE m3ter_payloads SET queue_status=$2,reason=$3,is_verified=$4,checked_at=now() WHERE id=$1', [row.id, status, reason, consumed])
  }
  return rows.length
}
function unresolved(root) {
  if (!fs.existsSync(root)) return []
  return fs.readdirSync(root).filter(name => {
    const dir = path.join(root, name)
    return fs.existsSync(path.join(dir, 'paid-attempt.json')) &&
      !['complete.json', 'replacement/complete.json', 'superseded.json'].some(file => fs.existsSync(path.join(dir, file)))
  })
}
// Keep the interval from the latest confirmed batch when a worker is restarted.
function firstCheckAt(root, interval, now = Date.now()) {
  if (unresolved(root).length) return now
  let latest = 0
  for (const batch of fs.readdirSync(root, { withFileTypes: true })) {
    if (!batch.isDirectory()) continue
    for (const file of ['complete.json', 'replacement/complete.json']) {
      const completed = fs.statSync(path.join(root, batch.name, file), { throwIfNoEntry: false })
      if (completed) latest = Math.max(latest, completed.mtimeMs)
    }
  }
  return latest ? Math.max(now, latest + interval * 1000) : now
}
function startWorker(db, chain, state, lookupRequest = requestDetails, guard = job => job(), root = process.env.BATCH_DIR || '/data/batches') {
  fs.mkdirSync(root, { recursive: true })
  state = new Proxy(state, { set(object, name, value) {
    object[name] = value
    const file = path.join(path.dirname(process.env.BATCH_DIR || '/data/batches'), 'status.json')
    fs.writeFileSync(file + '.tmp', JSON.stringify({ ...object, updatedAt: new Date().toISOString() }))
    fs.renameSync(file + '.tmp', file)
    return true
  } })
  let stopping = false, child, timer, activeTask = Promise.resolve()
  const interval = Number(process.env.PROVE_INTERVAL_SECONDS || 43200)
  if (!Number.isSafeInteger(interval) || interval < 30) throw new Error('PROVE_INTERVAL_SECONDS must be >=30')
  async function runHost(out, command, maxActions = process.env.MAX_ACTIONS || 10000) {
    if (stopping) return 1
    const logfile = fs.openSync(path.join(out, 'host.log'), 'a', 0o600)
    const exit = await new Promise((resolve, reject) => {
      child = spawn(process.env.PROVER_BINARY || '/usr/local/bin/m3tering-prover', [command], {
        env: { ...process.env, OUTPUT_DIR: out, MAX_ACTIONS: String(maxActions) }, stdio: ['ignore', logfile, logfile]
      })
      child.on('error', reject); child.on('exit', (code, signal) => {
        if (signal === 'SIGKILL' && !fs.existsSync(path.join(out, 'paid-attempt.json'))) {
          fs.writeFileSync(path.join(out, 'reduce-batch.json'), JSON.stringify({reason: 'local execution killed before purchase'}))
        }
        resolve(code === null ? 1 : code)
      })
    }).finally(() => { fs.closeSync(logfile); child = null })
    state.worker = exit === 0 ? 'idle' : 'batch failed; inspect host.log'
    console.log(`Batch ${command} finished with exit ${exit}: ${path.basename(out)}`)
    return exit
  }
  const has = (out, file) => fs.existsSync(path.join(out, file))
  const read = (out, file) => JSON.parse(fs.readFileSync(path.join(out, file), 'utf8'))
  function mark(out, file, value) {
    const target = path.join(out, file)
    fs.writeFileSync(target + '.tmp', JSON.stringify(value), { flush: true })
    fs.renameSync(target + '.tmp', target)
    syncDirectory(out)
  }
  function syncDirectory(out) {
    const fd = fs.openSync(out, 'r')
    try { fs.fsyncSync(fd) } finally { fs.closeSync(fd) }
  }
  async function queueReady() {
    state.worker = 'checking queue'
    await prepare(db, chain, Number(process.env.MAX_ACTIONS || 10000))
    const ready = await db.one("SELECT count(*)::integer AS count FROM m3ter_payloads WHERE NOT is_verified AND queue_status='ready'")
    return ready.count > 0
  }
  async function inspectAttempt(out, requestId) {
    if (has(out, 'terminal-failure.json')) {
      const marker = read(out, 'terminal-failure.json')
      if (marker.requestId !== requestId) throw Error('Failure marker mismatch')
      return marker.policy
    }
    const record = await lookupRequest(requestId)
    const policy = failurePolicy(record, read(out, 'transition.json').public_values)
    if (policy !== 'recover') {
      mark(out, 'terminal-failure.json', { requestId, policy, error: record.error,
        fulfillment: record.fulfillmentStatus, execution: record.executionStatus,
        operator: record.fulfiller?.toString('hex'), checkedAt: new Date().toISOString() })
    }
    return policy
  }
  async function recoverBatch(original) {
    const replacement = path.join(original, 'replacement')
    const retryPaid = ['paid-attempt.json', 'request.json', 'proof.bin', 'transaction.json'].some(file => has(replacement, file))
    const out = retryPaid ? replacement : original
    if (['proof.bin', 'transaction.json'].some(file => has(out, file))) {
      state.worker = 'recovering saved proof or transaction'
      await runHost(out, 'recover')
      return
    }
    if (!has(out, 'request.json')) {
      state.worker = 'paused: ambiguous paid request in ' + path.relative(root, out)
      return
    }
    const { request_id: requestId } = read(out, 'request.json')
    const policy = await inspectAttempt(out, requestId)
    if (policy === 'recover') {
      state.worker = 'recovering SP1 request ' + requestId
      await runHost(out, 'recover')
      return
    }
    if (policy !== 'replace' || retryPaid) {
      state.worker = 'needs review: terminal SP1 request ' + requestId
      return
    }
    const snapshot = await chain.snapshot('finalized')
    let pending = false
    for (const [id, actions] of Object.entries(read(original, 'input.json').actions)) {
      const { nonce } = await snapshot.meter(Number(id))
      if (actions.some(action => parseInt(action.message.slice(0, 8), 16) > nonce)) pending = true
    }
    if (!pending) {
      mark(original, 'superseded.json', { requestId, block: snapshot.block.hash })
      state.worker = 'original readings already committed'
      return
    }
    if (!await queueReady()) { state.worker = 'waiting for eligible readings'; return }
    // A fixed child directory links both attempts and shares the host's exclusive
    // output lock across restarts. Its paid marker consumes the single retry.
    fs.mkdirSync(replacement, { recursive: true })
    state.worker = 'replacing terminal SP1 request ' + requestId
    syncDirectory(original)
    let limit = Number(process.env.MAX_ACTIONS || 10000)
    while (!stopping) {
      fs.rmSync(path.join(replacement, 'reduce-batch.json'), { force: true })
      const exit = await runHost(replacement, 'run', limit)
      if (!exit || stopping) return
      if (has(replacement, 'paid-attempt.json')) {
        state.worker = 'replacement needs recovery: ' + path.relative(root, replacement)
        if (has(replacement, 'request.json') && !has(replacement, 'proof.bin') && !has(replacement, 'transaction.json')) {
          const id = read(replacement, 'request.json').request_id
          if (await inspectAttempt(replacement, id) !== 'recover') state.worker = 'needs review: terminal SP1 replacement ' + id
        }
        return
      }
      if (!has(replacement, 'reduce-batch.json') || limit <= 1) return
      limit = Math.max(1, Math.floor(limit / 2))
    }
  }
  async function tick() {
    if (stopping) return
    try {
      await guard(async () => {
        const blocked = unresolved(root)
        if (blocked.length) {
          if (process.env.PROVING_ENABLED !== 'true') { state.worker = 'recovery paused by configuration'; return }
          await recoverBatch(path.join(root, blocked[0]))
          return
        }
        if (!await queueReady()) { state.worker = 'idle'; return }
        if (process.env.PROVING_ENABLED !== 'true') { state.worker = 'paused by configuration'; return }
        let maxActions = Number(process.env.MAX_ACTIONS || 10000)
        // Halve only after a local cycle/PGU admission failure, before any purchase.
        while (!stopping) {
          const out = path.join(root, new Date().toISOString().replace(/[:.]/g, '-') + '-' + require('crypto').randomBytes(4).toString('hex'))
          fs.mkdirSync(out)
          state.worker = 'proving'
          const exit = await runHost(out, 'run', maxActions)
          if (exit && !stopping && has(out, 'request.json') && !has(out, 'proof.bin') && !has(out, 'transaction.json')) {
            await recoverBatch(out)
            break
          }
          if (exit === 0 || maxActions <= 1 || fs.existsSync(path.join(out,'paid-attempt.json')) || !fs.existsSync(path.join(out,'reduce-batch.json'))) break
          maxActions = Math.max(1, Math.floor(maxActions / 2))
          console.log(`Reducing local execution batch to ${maxActions} actions before any proof purchase`)
        }
      })
    } catch { state.worker = 'retrying after error'; console.warn('Worker check failed; retrying at next interval') }
    finally { if (!stopping) timer = setTimeout(() => { activeTask = tick() }, interval * 1000) }
  }
  const first = firstCheckAt(root, interval)
  const delay = Math.max(1000, first - Date.now())
  if (delay > 1000) state.worker = 'scheduled for ' + new Date(first).toISOString()
  timer = setTimeout(() => { activeTask = tick() }, delay)
  return { async stop() { stopping = true; clearTimeout(timer); if (child) child.kill('SIGTERM'); await activeTask } }
}
module.exports = { prepare, unresolved, startWorker, firstCheckAt }
