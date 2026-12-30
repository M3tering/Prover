'use strict'
// Generate disposable synthetic signatures for offline SP1 execution.
// None of these deterministic test identities should ever be registered.
const { createHash, createPrivateKey, createPublicKey, sign } = require('node:crypto')
const words = Number(process.argv[2])
const lanes = Number(process.argv[3])
if (!Number.isInteger(words) || words < 1 || words > 4096 || ![1, 2, 3, 4].includes(lanes)) {
  throw Error('usage: node ops/account-fixture.cjs <words 1..4096> <lanes 1..4>')
}
const input = { chain_id: '0x1', rollup: '0x' + '11'.repeat(20), anchor: {number:0,header:"0x",account:"0x",account_proof:[],storage:{}}, keys: {}, actions: {} }
for (let slot = 0; slot < words; slot++) {
  input.keys[slot] = Array(4).fill('0x' + '00'.repeat(32))
  for (let lane = 0; lane < lanes; lane++) {
    const id = 4 * slot + lane
    const seed = createHash('sha256').update('m3tering-fixture-' + id).digest()
    const privateKey = createPrivateKey({
      format: 'der', type: 'pkcs8',
      key: Buffer.concat([Buffer.from('302e020100300506032b657004220420', 'hex'), seed])
    })
    const key = createPublicKey(privateKey).export({format:'jwk'})
    input.keys[slot][lane] = '0x' + Buffer.from(key.x, 'base64url').toString('hex')
    const message = Buffer.alloc(9)
    message.writeBigUInt64BE(10001000000n + BigInt(id), 1)
    input.actions[id] = [{message: message.toString('hex'), signature: sign(null, message, privateKey).toString('hex')}]
  }
}
process.stdout.write(JSON.stringify(input) + '\n')
