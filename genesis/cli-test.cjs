// Exercise the packaged CLI against a recorded Sepolia trie, without a wallet or paid proof.
const fs = require('node:fs/promises')
const os = require('node:os')
const path = require('node:path')
const http = require('node:http')
const { promisify } = require('node:util')
const exec = promisify(require('node:child_process').execFile)
const assert = require('node:assert/strict')
const { decodeRlp, keccak256, toBeHex, toQuantity } = require('../services/node_modules/ethers')
const pgp = require('../services/node_modules/pg-promise')()
const MigrationManager = require('../services/db/migration-manager')
const fixture = require('../fixtures/fork-genesis.json')
const fields = [
  'parentHash',
  'sha3Uncles',
  'miner',
  'stateRoot',
  'transactionsRoot',
  'receiptsRoot',
  'logsBloom',
  'difficulty',
  'number',
  'gasLimit',
  'gasUsed',
  'timestamp',
  'extraData',
  'mixHash',
  'nonce',
  'baseFeePerGas',
  'withdrawalsRoot',
  'blobGasUsed',
  'excessBlobGas',
  'parentBeaconBlockRoot',
  'requestsHash',
  'blockAccessListHash',
  'slotNumber'
]

async function main() {
  const elfDir = path.resolve(__dirname, '../release')
  const host = path.resolve(process.env.GENESIS_TEST_HOST || 'target/debug/m3tering-prover')
  const witness = await fs.readFile(path.join(__dirname, 'tests/fixtures/sepolia-12327720.rlp'))
  const [header, , account, accountProof, slots] = decodeRlp(witness)
  const data = Object.fromEntries(
    decodeRlp(header).map((value, i) => [
      fields[i],
      value === '0x' && fields[i] !== 'extraData' ? '0x0' : value
    ])
  )
  const block = { ...data, hash: keccak256(header), transactions: [], uncles: [] }
  let finalized = false
  const calls = []
  const storage = new Map(slots)
  const request = ({ method, params, id }) => {
    const reply = { id, jsonrpc: '2.0' }
    if (method === 'eth_chainId') return { ...reply, result: '0xaa36a7' }
    if (method === 'eth_getBlockByNumber')
      return {
        ...reply,
        result: !finalized && params[0] === 'finalized' ? { ...block, number: toQuantity(fixture.blockNumber - 1) } : block
      }
    if (method === 'eth_call') {
      calls.push(params[0].to.toLowerCase())
      // The gateway returns an unavailable route. Stop before any proof purchase.
      return { ...reply, result: toBeHex(0, 64) }
    }
    if (method === 'eth_getProof') {
      if (params[1].length || params[2] !== block.number)
        return {
          ...reply,
          error: { code: 4444, message: 'distance to target block exceeds maximum proof window' }
        }
      return {
        ...reply,
        result: {
          nonce: account[0],
          balance: account[1] === '0x' ? '0x0' : account[1],
          storageHash: account[2],
          codeHash: account[3],
          accountProof
        }
      }
    }
    if (method === 'eth_getCode')
      return { ...reply, error: { code: 4444, message: 'pruned history unavailable' } }
    if (method === 'eth_getStorageAt')
      return { ...reply, result: toBeHex(BigInt(storage.get(toBeHex(params[1], 32)) || 0), 32) }
    return { ...reply, error: { code: -32601, message: 'Unexpected RPC ' + method } }
  }
  const server = http.createServer(async (req, res) => {
    let body = ''
    for await (const chunk of req) body += chunk
    const input = JSON.parse(body)
    res.setHeader('content-type', 'application/json')
    res.end(JSON.stringify(Array.isArray(input) ? input.map(request) : request(input)))
  })
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'm3ter-cli-'))
  const db = pgp(process.env.TEST_DATABASE_URL)
  try {
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
    await db.task((c) =>
      new MigrationManager(c, path.join(__dirname, '../services/db/migrations')).runMigrations()
    )
    await db.none(
      "INSERT INTO node_identity VALUES(true,'11155111',$1,$1) ON CONFLICT DO NOTHING",
      fixture.parent.toLowerCase()
    )
    const env = {
      ...process.env,
      ROLLUP_ADDRESS: fixture.parent,
      CHAIN_ID: '11155111',
      DATABASE_URL: process.env.TEST_DATABASE_URL,
      RPC_URL: 'http://127.0.0.1:' + server.address().port,
      FORK_RPC_URL: '',
      FORK_DIR: root,
      PROVER_RELEASE_DIR: elfDir
    }
    const result = await exec(host, ['fork', 'recorded-sepolia'], { env })
    console.log(result.stdout)
    const out = path.join(root, 'recorded-sepolia')
    assert.deepEqual(JSON.parse(await fs.readFile(path.join(out, 'snapshot.json'))), {
      ...fixture,
      chainId: '11155111'
    })
    assert.deepEqual(await fs.readFile(path.join(out, 'witness.rlp')), witness)
    // The historical parent predates the current payload and has no layout getters.
    finalized = true
    await assert.rejects(
      exec(process.execPath, [path.join(__dirname, '../services/fork/cli.cjs'), 'recorded-sepolia', '--prove'], {
        env: { ...env, FORK_OUTPUT: out, GENESIS_HOST: '/bin/false' },
        timeout: 30000
      }),
      (err) => err.stderr.includes('SP1 Groth16 verifier route unavailable')
    )
    assert.deepEqual(calls, [require('../release/fork-rollup.json').verifier.toLowerCase()])
    assert.equal((await db.one('SELECT rollup FROM node_identity')).rollup, fixture.parent.toLowerCase())
    assert.equal((await db.one('SELECT count(*)::int AS n FROM rollup_forks')).n, 0)
    console.log(
      'CLI verified the Sepolia fixture in SP1 without buying a proof or changing the active target.'
    )
  } finally {
    server.close()
    pgp.end()
    await fs.rm(root, { recursive: true, force: true })
  }
}
main().catch((e) => {
  console.error(e.stderr || e.message)
  process.exitCode = 1
})
