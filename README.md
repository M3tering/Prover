# M3tering Prover

The M3tering Prover lets Ethereum contracts read how much energy a meter has recorded. A meter signs each reading. The prover collects those readings and submits one update covering many of them. The [Rollup contract](https://github.com/M3tering/Rollup/tree/propter-polar-bear) accepts the update after verifying a cryptographic proof that the readings were signed by the registered meters and counted in order.

## Follow a reading

1. **The meter signs.** Its owner registers an Ed25519 public key on the Rollup. Each reading contains the energy measured since the preceding reading, in milliwatt-hours (mWh), and a sequence number called a *nonce*. A new meter starts at nonce 1.
2. **The API queues it.** Readings arrive over HTTP, Streamr or optional Waku. The API checks the signature against the meter's registered key and stores the reading in PostgreSQL. If readings 1 and 3 arrive together, the worker can include 1 immediately. Reading 3 waits for 2. Sending an identical reading twice cannot increase the meter's balance twice.
3. **The worker proves a batch.** The worker reads the current meter state from Ethereum and selects consecutive readings that fit its proving and transaction budgets. It runs the accounting program locally, then asks the SP1 prover network to produce a proof of that computation.
4. **The Rollup records the result.** The worker submits the proof and updated storage words to Ethereum. The Rollup checks the proof against its current state and signing keys. After a successful commit, other contracts can read each meter's cumulative watt-hours (Wh) and latest nonce.

Accounting rounds once **per meter, per commit**. For example, two readings of 600 mWh in the same commit add 1 Wh and advance the nonce twice. If the worker includes them in separate commits, each rounds down to 0 Wh. This rule matters when changing how the worker groups readings.

## Start contributing

The accounting tests exercise signatures, nonce ordering, and energy conversion locally. You can run them without a wallet, a database, or SP1 credits. With the Rust toolchain specified in [rust-toolchain.toml](rust-toolchain.toml), run these commands from a new checkout:

```sh
git clone --branch propter-polar-bear https://github.com/M3tering/Prover.git
cd Prover
cargo test --locked -p m3tering-protocol
```

| If you want to change… | Start here |
| --- | --- |
| How readings become balances | [Accounting rules and unit tests](lib/src/accounting.rs), then [the batch transition](lib/src/transition.rs) |
| How readings reach the queue | [API startup](services/index.js), [HTTP](services/ingestion/http.js), [Streamr](services/ingestion/streamr.js), [Waku](services/ingestion/waku.js), and [shared validation](services/validation.js) |
| When readings are proved or retried | [Worker startup](services/worker-main.js), [proof scheduler](services/proving/scheduler.js), and [SP1 recovery](services/proving/sp1-recovery.js) |
| How a proof is generated and submitted | [SP1 guest](program/src/main.rs), the program whose execution is proved, and [Rust host](host/src/main.rs), which reads Ethereum state and submits the result |

For API or worker changes, use Node.js 24 and run `npm ci --prefix services`, then `npm test --prefix services`. To include the PostgreSQL integration test, point `TEST_DATABASE_URL` at a disposable database: the test clears its queue table. For changes to the guest or contract encoding, [protocol CI](.github/workflows/test.yml) shows how to rebuild the guest and verify it against the checked-in fixtures.

## Run a node

From the repository root, use Docker with Compose. Setup asks for a Sepolia RPC URL, a deployed Rollup address, wallet credentials, and the optional action intake settings. Choose **no** when asked to enable paid proving if you only want to receive and inspect readings.

```sh
./node setup
./node start
./node status
docker compose exec -T api node -e 'fetch("http://127.0.0.1:3000/health").then(r => r.json()).then(console.log)'
```

Setup saves credentials in a private `.env`. Paid operation needs ETH on the configured chain for commits and PROVE credits on SP1 for proof requests. The worker checks for eligible readings every 12 hours by default, measured from the end of each run. After a restart it honors the configured interval from the last completed batch. Unresolved paid attempts resume immediately. Set the interval and spending limits in `.env` and apply changes with `./node start`. The [configuration example](.env.example) lists the available settings. The Ethereum RPC must support block-hash-pinned calls and gas estimation with state overrides.

### Configure action intake

Configure only the paths this prover should receive from. An unset or blank value turns its path off. Apply changes with `docker compose up -d --no-deps api`.

| Receive using | Set in the prover's `.env` |
| --- | --- |
| Direct HTTPS | `HTTP_PORT` (host port, e.g. `19000`, behind your TLS proxy). When running directly with npm, set `PORT` instead. |
| Streamr | `STREAM_ID` (the publisher's stream ID) |
| Waku | `WAKU_REST_URL` (your Edge client's private REST endpoint) |

For a gossip-only prover, leave `HTTP_PORT` blank. The API omits `POST /batch-payloads` and binds its health listener to loopback inside the container. Run the health command above to see which paths are active. An empty stream ID or Waku URL skips the respective network client, even if credentials or a content topic are present. With all three paths off, the worker can still process previously queued readings.

### Send a reading

The M3ter NFT owner calls `setPublicKey(id, key)` on the Rollup before the first submission. Send a JSON object with a numeric `m3ter_id` and a hex string named `message`. To construct that string, encode the nonce and mWh as two unsigned, four-byte big-endian integers, sign those eight raw bytes, and append the 64-byte signature. For nonce 1 and 600 mWh the signed bytes are `0000000100000258`.

```json
{"m3ter_id": 7, "message": "0000000100000258<replace with 128 hex characters of signature>"}
```

With `HTTP_PORT=19000`, save the signed object as `reading.json` and post it to the local node:

```sh
curl -sS -H 'Content-Type: application/json' --data-binary @reading.json \
  http://127.0.0.1:19000/batch-payloads
```

The endpoint also accepts an array. A `202` response reports how many entries were `accepted`, `duplicates`, or `discarded`. Accepted readings are queued for proving. For public HTTPS, put a TLS proxy in front of the local endpoint. See the [nginx example](ops/test-prover.nginx.conf).

Publishers can safely resend pending readings across all three transports. The API groups identical signed readings within each batch and checks a bounded, in-memory cache shared by the transports. For cache misses, it looks up pending records in one PostgreSQL query. An exact match requires the same meter ID, signed message and signature. A different payload at the same nonce still goes through validation and conflict handling. The worker rechecks signatures against the current finalized keys before proving.

The cache holds up to 131,072 entries for up to two hours. It resets on restart or Rollup change and never supplies proof inputs. An exact replay can still count as a duplicate shortly after its nonce is committed. A duplicate response alone does not establish on-chain inclusion. Check the finalized Rollup before dropping local data. The `replayHits.memory` and `replayHits.database` counters on `GET /health` count readings filtered by each check since startup.

Use `./node gaps` to see which readings are pending and whether any nonces are missing. Use `./node logs worker` to follow a batch. The worker resumes saved proof requests after interruptions. If SP1 confirms that execution succeeded but proving failed, the worker can buy one replacement after rechecking the readings. If recovery needs operator review, `./node status` identifies the attempt. Back up PostgreSQL with `./node backup` and preserve the Docker `proofs` volume alongside it.

The Streamr subscriber keeps a direct connection to the configured stream. The SDK's telemetry and WebSocket listener are disabled. The connection cleanup threshold is 16. Streamr can retain additional peers for active network operations, and discovery and routing still consume bandwidth between deliveries.

When Streamr is configured, `GET /health` includes the number of batches processed (`streamrBatches`) and the sum of accepted and duplicate readings (`streamrActions`). After the first successful ingestion, `streamrLastBatch` gives its UTC time and accepted, duplicate and discarded counts. A batch that is entirely duplicates still confirms delivery. Counters reset when the API restarts. A subscription alone does not confirm delivery.

The Streamr subscriber processes one message at a time. A transient validation-service failure gets two short retries before the subscriber advances. The next publisher rebroadcast covers longer outages.

## Forking a Rollup

Use a name to identify the fork. The first command captures the active parent’s state, discovers occupied words and registered keys from its events, and verifies the private snapshot in SP1 without purchasing a proof. The second command reuses those files, obtains a Groth16 proof from the SP1 network, deploys the child, and makes it this node’s commitment target.

```sh
./node fork december
./node fork december --broadcast
```

You can run just the second command. To export a proof and constructor inputs without switching the node, use `./node fork december --prove`. The worker’s proofs volume stores `snapshot.json`, `witness.rlp`, `proof.hex` and the SP1 request under `/data/forks/december/`. Reuse the same name to resume. To pick an earlier finalized block, supply `--block NUMBER` on the first invocation. On a pruned endpoint, the CLI tries IDs from the local queue and a bounded scan. If the root check fails, use a new name and supply candidate meter IDs as `--ids '[4,8,32,33]'`. Include every registered key and at least one ID per occupied word. The guest recomputes the complete parent storage root, so omitted data fails verification. The default snapshot uses a finalized block. On a head-only proof provider, the CLI captures the numbered head and waits for that exact block to finalize before requesting a paid proof. Set `FORK_RPC_URL` to an archive endpoint on the same chain for older blocks. The deployment RPC must support gas estimation with state overrides. Explicit `--prove` and `--broadcast` commands authorize a genesis proof purchase independently of the scheduler and honor its configured SP1 spending limits. The worker image includes the genesis ELF and matching contract creation bytecode.

**Cutover.** Normal batches can continue on the parent while genesis is being proved. Before deployment, the command waits for active node work and checks for unresolved paid parent batches. It checks gas and balances, journals one signed Ethereum transaction in PostgreSQL, and pauses parent submissions. Once the canonical creation receipt is finalized and its fork event matches, a single database transaction switches the active address and reclassifies queued readings against the imported nonces. The worker and ingestion API resolve that address automatically, including after restarts. A reverted deployment keeps the parent active. If the CLI disconnects after journaling, the worker resumes the same signed transaction. Back up the database and proofs volume together.

Owners must register their keys on the child before that meter’s readings can advance. Retained readings newer than the snapshot are rechecked against those keys. If a carried reading conflicts with a new reading at the same nonce, the valid signature under the child’s key wins. A displaced parent reading is archived. Readings already counted at genesis stay consumed. Existing proof archives stay associated with the parent. The node’s switch is local; other nodes and applications choose their own canonical address. The constructor imports all nonzero words in one creation transaction and needs the parent block within Ethereum’s block-hash history when the transaction lands.

The release manifest in `release/fork-rollup.json` pins the Rollup source revision and genesis verification key. Contributors can rebuild the guest using `./genesis/build-guest` with SP1 v6.3.1 and compare it with `release/genesis.elf`.

## Read the on-chain state

The Rollup packs four meters into each 32-byte storage word. For a meter ID, read `words(id / 4)` using integer division. If the slot is beyond `wordCount()`, the meter has zero state. In an allocated word, select the 64-bit lane at offset `64 * (id % 4)` from the least significant bit. The low 40 bits hold cumulative Wh and the high 24 bits hold the nonce.

Each commit supplies the changed words in ascending slot order. Each record contains a four-byte slot number followed by its full 32-byte replacement, both big-endian. The proof binds the chain, Rollup address, old and new words, and keys used for the update. A successful commit emits the same records in `StateCommitted(bytes updates)`. The [encoding fixture](fixtures/encoding.json) gives a worked input for testing decoders.

## Optional Waku ingestion

Each prover may run its own Logos Delivery v0.41.1 Edge client and use public Filter peers. Configure the API's `WAKU_REST_URL` to reach that client's private REST endpoint from the API container. A Docker container's loopback refers to that container. A client on the same private Docker network can be reached by its service name. Use one reader per client because the received-event endpoint drains its cache.

```sh
logosdeliverynode --entry-layer=messaging --mode=Edge --preset=logos.test --reliability=false --rest=true --rest-address=127.0.0.1 --rest-port=8645
```

The example binds REST for a client running alongside the API in the same network namespace. Set `WAKU_CONTENT_TOPIC` consistently for the deployment (default `/m3tering/1/actions/raw`). Each message contains an eight-byte big-endian meter ID followed by up to 100 signed 72-byte actions for that meter. The API checks each new reading for a valid signature, nonce and uniqueness. Exact replays use the same duplicate filter as HTTPS and Streamr. The Sepolia deployment uses the public `logos.test` preset on both ends. After processing a Waku batch, `GET /health` includes `wakuLastIngest` with its UTC time, Waku message hash, meter ID and counts of new, duplicate and discarded actions for the latest ingestion chunk. This field resets when the API restarts. The API reports its Waku state in `/health` and retries local edge failures independently of HTTPS and Streamr. A configured topic requires available Filter service peers. Publishers retain and resend pending actions until the finalized Rollup nonce advances. [Logos Delivery release](https://github.com/logos-messaging/logos-delivery/releases/tag/v0.41.1)
