'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { firstCheckAt } = require('../proving/scheduler')

test('a restart respects the configured interval and prioritizes outstanding paid work', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'prover-schedule-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const now = Date.UTC(2026, 11, 7)
  const hour = 3600
  const hourMs = hour * 1000
  assert.equal(firstCheckAt(root, 24 * hour, now), now)

  for (const [batch, hoursAgo] of [['a-newer', 6], ['z-older', 16]]) {
    const dir = path.join(root, batch)
    fs.mkdirSync(dir)
    const marker = path.join(dir, 'complete.json')
    fs.writeFileSync(marker, '{}')
    const time = new Date(now - hoursAgo * hourMs)
    fs.utimesSync(marker, time, time)
  }

  assert.equal(firstCheckAt(root, 24 * hour, now), now + 18 * hourMs)
  assert.equal(firstCheckAt(root, 12 * hour, now), now + 6 * hourMs)
  assert.equal(firstCheckAt(root, 4 * hour, now), now)

  const pending = path.join(root, 'pending')
  fs.mkdirSync(pending)
  fs.writeFileSync(path.join(pending, 'paid-attempt.json'), '{}')
  assert.equal(firstCheckAt(root, 24 * hour, now), now)
})
