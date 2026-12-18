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
  const meters = await db.any('SELECT DISTINCT m3ter_id FROM m3ter_payloads WHERE NOT is_verified ORDER BY m3ter_id')
  if (!meters.length) return 0
  const states = []
  for (const { m3ter_id } of meters) {
    const id = Number(m3ter_id)
    states.push({ id, ...await snapshot.meter(id) })
  }
  return db.tx(async tx => {
    await tx.none(`UPDATE m3ter_payloads SET queue_status='pending',reason=NULL
      WHERE NOT is_verified AND queue_status='ready'`)
    let selected = 0
    for (const { id, key, nonce, account } of states) {
      await tx.none(`UPDATE m3ter_payloads SET is_verified=true,queue_status='consumed',reason=NULL,checked_at=now()
        WHERE m3ter_id=$1 AND NOT is_verified AND nonce <= $2`, [id, nonce])
      if (selected === limit) continue
      // Only a consecutive prefix can enter the guest. The batch limit counts
      // accepted actions, so a gap in one meter never consumes another's budget.
      const rows = await tx.any(`SELECT id,nonce,energy,message,signature FROM m3ter_payloads
        WHERE m3ter_id=$1 AND NOT is_verified AND nonce BETWEEN $2 AND $3
        ORDER BY nonce`, [id, nonce + 1, nonce + limit - selected])
      const ready = []
      let energy = 0n
      for (const row of rows) {
        const next = nonce + ready.length + 1
        let reason
        if (Number(row.nonce) !== next) reason = 'nonce gap'
        else {
          try {
            authenticate(row, key)
            if (parseInt(row.message.slice(0, 8), 16) !== next ||
                parseInt(row.message.slice(8), 16) !== Number(row.energy)) throw Error('fields')
            energy += BigInt(row.energy)
            if (account + energy / 1000n > (1n << 40n) - 1n) reason = 'account capacity exhausted'
          } catch { reason = 'invalid signed action for current key' }
        }
        if (reason) {
          await tx.none("UPDATE m3ter_payloads SET queue_status='waiting',reason=$2,checked_at=now() WHERE id=$1", [row.id, reason])
          break
        }
        ready.push(row.id)
      }
      if (ready.length) {
        await tx.none("UPDATE m3ter_payloads SET queue_status='ready',reason=NULL,checked_at=now() WHERE id=ANY($1::int[])", [ready])
        selected += ready.length
      }
    }
    return selected
  })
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
    let nextCheck = interval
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
    } catch (error) {
      nextCheck = Math.min(interval, 300)
      state.worker = 'retrying after error'
      console.warn('Worker check failed (%s); retrying in %d seconds', error.code || error.name || 'Error', nextCheck)
    }
    finally { if (!stopping) timer = setTimeout(() => { activeTask = tick() }, nextCheck * 1000) }
  }
  const first = firstCheckAt(root, interval)
  const delay = Math.max(1000, first - Date.now())
  if (delay > 1000) state.worker = 'scheduled for ' + new Date(first).toISOString()
  timer = setTimeout(() => { activeTask = tick() }, delay)
  return { async stop() { stopping = true; clearTimeout(timer); if (child) child.kill('SIGTERM'); await activeTask } }
}
module.exports = { prepare, unresolved, startWorker, firstCheckAt }
