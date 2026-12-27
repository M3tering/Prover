const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs/promises')
const os = require('node:os')
const path = require('node:path')
const { Wallet, Interface, Transaction, getAddress, id } = require('ethers')
const { decodeAccounts, stage, advance } = require('../fork/deploy.cjs')
const { identity, withActive, exclusive, batchRoot } = require('../fork/target.cjs')
const { discover } = require('../fork/snapshot.cjs')

test('discover keys and occupied words, including inherited words without a registered key', async () => {
  const iface = new Interface([
    'event KeyChanged(uint64 indexed id,bytes32 key)',
    'event StateCommitted(bytes updates)'
  ])
  const records = '0x00000008' + '00'.repeat(32)
  const rpc = {
    send: async (method, args) => {
      if (method === 'eth_getCode') return BigInt(args[1]) >= 9n ? '0x11' : '0x'
      const range = args[0]
      assert.equal(range.fromBlock, '0x9')
      assert.equal(range.toBlock, '0xb')
      return [
        iface.encodeEventLog('StateCommitted', [records]),
        iface.encodeEventLog('KeyChanged', [7, id('key')])
      ]
    }
  }
  const keys = new Set()
  assert.deepEqual(await discover(rpc, Wallet.createRandom().address, 11, keys), [32, 7])
  assert.deepEqual([...keys], [id('key')])
})
test(
  'journal resumes the same transaction, activates after finality, and rolls back a failed cutover',
  { skip: !process.env.TEST_DATABASE_URL },
  async () => {
    const env = { ...process.env }
    const pgp = require('pg-promise')()
    const admin = pgp(process.env.TEST_DATABASE_URL)
    const schema = 'fork_test_' + process.pid
    // Isolate this test from the legacy queue integration suite on the same runner.
    const conn = new URL(process.env.TEST_DATABASE_URL)
    conn.searchParams.set('options', '-c search_path=' + schema)
    const db = pgp(conn.toString())
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'fork-target-'))
    const wallet = Wallet.createRandom(),
      parent = Wallet.createRandom().address.toLowerCase()
    Object.assign(process.env, {
      RPC_URL: 'http://unused',
      CHAIN_ID: '11155111',
      ROLLUP_ADDRESS: parent,
      PRIVATE_KEY: wallet.privateKey,
      BATCH_DIR: root,
      MAX_FEE_PER_GAS_WEI: '100',
      MAX_PRIORITY_FEE_PER_GAS_WEI: '2'
    })
    const manifest = {
      abi: [
        'constructor(address,uint256,uint256,bytes,bytes)',
        'event Forked(address indexed parent,uint256 indexed blockNumber,bytes32 indexed blockHash)'
      ],
      bytecode: '0x6000'
    }
    const hash = id('parent'),
      included = id('included')
    const data = Buffer.alloc(36)
    data.writeUInt32BE(8)
    data.writeBigUInt64BE(20n, 28)
    data.writeBigUInt64BE(99n, 21)
    data.writeUInt32BE(123, 4)
    const snap = {
      chainId: '11155111',
      parent,
      blockNumber: 100,
      length: 9,
      blockHash: hash,
      records: '0x' + data.toString('hex')
    }
    assert.deepEqual(decodeAccounts(snap.records), { 32: '20', 33: '99' })
    let receipt = null,
      finalized = 101,
      seen = []
    const rpc = {
      getNetwork: async () => ({ chainId: 11155111n }),
      getBlock: async (b) => ({
        number: b === 'finalized' ? finalized : b === 'latest' ? 105 : b,
        hash: b === 100 ? hash : included,
        baseFeePerGas: 1n,
        gasLimit: 10000000n
      }),
      estimateGas: async () => 500000n,
      getBalance: async () => 1000000000n,
      getTransactionCount: async () => 0,
      getTransactionReceipt: async () => receipt,
      getTransaction: async () => null,
      broadcastTransaction: async (raw) => seen.push(raw)
    }
    try {
      await admin.none('CREATE SCHEMA ' + schema)
      const MigrationManager = require('../db/migration-manager')
      await db.task((c) => new MigrationManager(c, path.join(__dirname, '../db/migrations')).runMigrations())
      await db.none("INSERT INTO node_identity VALUES(true,'11155111',$1,$1)", parent)
      await db.none(
        "INSERT INTO m3ter_payloads(m3ter_id,energy,message,signature,is_verified) VALUES(32,20999,'a','b',false),(32,21000,'c','d',true)"
      )
      await withActive(db, async () => assert.equal(await exclusive(db, async () => assert.fail()), false))
      assert.ok(await stage(db, rpc, manifest, 'fork', snap, '0x11'))
      await assert.rejects(
        withActive(db, () => assert.fail()),
        /awaiting finality/
      )
      await advance(db, rpc, manifest)
      await advance(db, rpc, manifest)
      assert.equal(seen.length, 2)
      assert.equal(seen[0], seen[1])
      const f = await db.one('SELECT * FROM rollup_forks')
      assert.equal(Transaction.from(seen[0]).hash, f.tx_hash)
      const event = new Interface(manifest.abi).encodeEventLog('Forked', [parent, 100, hash])
      receipt = {
        status: 1,
        blockNumber: 105,
        blockHash: included,
        contractAddress: f.child,
        logs: [{ address: getAddress(f.child), ...event }]
      }
      await advance(db, rpc, manifest)
      assert.equal((await identity(db)).rollup, parent)
      finalized = 105
      await db.none(
        "ALTER TABLE node_identity ADD CONSTRAINT force_rollback CHECK (rollup = '" + parent + "')"
      )
      await assert.rejects(advance(db, rpc, manifest))
      assert.deepEqual(
        await db.map('SELECT is_verified FROM m3ter_payloads ORDER BY energy', [], (r) => r.is_verified),
        [false, true]
      )
      await db.none('ALTER TABLE node_identity DROP CONSTRAINT force_rollback')
      await advance(db, rpc, manifest)
      await advance(db, rpc, manifest)
      await withActive(db, async (row) => {
        assert.equal(row.rollup, f.child)
        assert.equal(batchRoot(row), path.join(root, 'forks', f.child))
      })
      assert.deepEqual(
        await db.map('SELECT is_verified FROM m3ter_payloads ORDER BY energy', [], (r) => r.is_verified),
        [true, false]
      )
      assert.equal((await db.one('SELECT status FROM rollup_forks')).status, 'active')
      const { ingest } = require('../validation')
      const { ed25519 } = require('@noble/curves/ed25519')
      const secret = new Uint8Array(32).fill(41)
      const key = Buffer.from(ed25519.getPublicKey(secret)).toString('hex')
      const message = '000000000000005208'
      const signature = Buffer.from(ed25519.sign(message, secret)).toString('hex')
      const input = { m3ter_id: 32, message: message + signature }
      const chain = { snapshot: async () => ({ meter: async () => ({ key, account: 20n }) }) }
      assert.equal((await ingest(db, chain, input, 'https')).accepted, 1)
      assert.equal((await ingest(db, chain, input, 'https')).duplicates, 1)
      const displaced = await db.one('SELECT parent,payload FROM displaced_fork_payloads')
      assert.equal(displaced.parent, parent)
      assert.equal(displaced.payload.message, 'c')
      // A reverted deployment releases the guard and retains the current child.
      snap.parent = f.child
      rpc.getTransactionCount = async () => 1
      assert.ok(await stage(db, rpc, manifest, 'reverted', snap, '0x22'))
      receipt = { ...receipt, status: 0 }
      await advance(db, rpc, manifest)
      assert.equal((await identity(db)).rollup, f.child)
      assert.equal((await db.one("SELECT status FROM rollup_forks WHERE name='reverted'")).status, 'failed')
    } finally {
      await admin.none('DROP SCHEMA IF EXISTS ' + schema + ' CASCADE')
      pgp.end()
      for (const k of Object.keys(process.env)) if (!(k in env)) delete process.env[k]
      Object.assign(process.env, env)
      await fs.rm(root, { recursive: true, force: true })
    }
  }
)
