# 🧮 M3tering Prover · Dénoncer

The prover verifies Ed25519 signatures over cumulative energy registers and commits the greatest authenticated total for each meter to the [Rollup](https://github.com/M3tering/Rollup/tree/denoncer). The SP1 guest checks one signed maximum per claimed meter. An untrusted host cannot manufacture energy by repeating a reading.

## How a register advances

Format zero signs exactly nine bytes. Sign the byte `00` and the unsigned big-endian uint64 cumulative total in milliwatt-hours. The prefix is part of the signature. Later formats use different prefixes. The meter ID, transport and optional extensions are outside the signed bytes. Each meter needs a dedicated key tied to its ID in the Rollup. See the [test vector](fixtures/register.json).

For example, readings of 600, 1250, 900 and 1250 mWh settle to 1250 mWh in any order. No intermediate evidence or rounding is required. Hardware must persist its cumulative register across reboots. An erroneously signed high total cannot be rolled back through normal submissions.

The intake API authenticates readings before storage. PostgreSQL uses exact decimal integers to preserve the entire uint64 range. The scheduler checks keys again, selects one maximum per meter and applies the proving and transaction budgets. A cold node needs only the current Rollup and a rebroadcast reading. The worker runs the SP1 guest locally before requesting a network proof.

### Overlapping submissions

Anyone can call `submitReading(id,message,r,s)` directly or operate an independent prover. Suppose a batch claims 100 mWh for meter 8 and 400 mWh for meter 9. While SP1 works, a direct submission raises meter 8 to 110 mWh. The proof still advances meter 9 to 400 mWh if its stored value is lower. The contract keeps 110 mWh for meter 8.

The host reads existing words to choose useful claims and estimate gas. The guest receives the chain ID (32 bytes), Rollup address (20 bytes), then one record per meter ordered by increasing ID. Each record concatenates the ID (8 bytes), public key (32), signed message (9) and Ed25519 signature (64). Integers are big-endian. The guest rejects duplicates, zero claims, invalid signatures and out-of-range IDs. Its single 32-byte public value binds the chain, deployment, slot numbers, claims and claimed keys. Stored balances never enter the proof.

After a restart, the worker can reuse a partially covered request or proof. It stops submitting once all claims are covered at finality. A key change for **any claimed meter** invalidates the statement while the key differs, including a meter whose total is already covered. The worker retires an unsigned attempt if its key differs at both finality and the current head. Signed transactions always go through transaction recovery. An ambiguous payment still requires review.

### Batch capacity

With the default current gas model and 15 million gas budgets, initial admission allows up to 647 existing words or 322 fresh words. Each word can carry one to four claims. The worker estimates the actual calldata on the target chain, reserves verifier gas and keeps 20% headroom. It checks the real transaction again after proving. The SP1 cycle, PGU, memory and price limits apply independently. Large batches can require a smaller set of claims even when the Ethereum transaction fits.

To measure a dense batch without a wallet or a proof purchase, run the following on a machine with sufficient shared memory. The higher cycle limit applies only to this command. Use `647 1` for one claim per slot.

```sh
node ops/register-fixture.cjs 647 4 > /tmp/denoncer-registers.json
SP1_ELF=release/program.elf WITNESS_FILE=/tmp/denoncer-registers.json MAX_PROVER_CYCLES=500000000 \
  cargo run --locked -p m3tering-prover --features proving -- execute-fixture
```

## Start contributing

The accounting tests exercise signatures, reordering, duplicates and exact mWh totals locally. You can run them without a wallet, a database, or SP1 credits. With the Rust toolchain specified in [rust-toolchain.toml](rust-toolchain.toml), run these commands from a new checkout:

```sh
git clone --branch denoncer https://github.com/M3tering/Prover.git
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

Use a fresh database, proofs volume and a new Rollup deployment matching [this guest and contract revision](release/program-build.json). The format byte alone cannot distinguish the older proof rules. Never reuse the previous deployment's packed state or queue. Build these branch images with `./node build` before starting unless you have published matching images yourself.

From the repository root, use Docker with Compose. Setup asks for a Sepolia RPC URL, a deployed Rollup address, wallet credentials, and the optional action intake settings. Choose **no** when asked to enable paid proving if you only want to receive and inspect readings.

```sh
./node setup
./node build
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

The M3ter NFT owner calls `setPublicKey(id, key)` on the Rollup before the first submission. Send a JSON object with a numeric `m3ter_id` and a hex string named `message`. This adapter concatenates the nine signed bytes and 64 signature bytes, ignoring any suffix. For a cumulative 600 mWh, sign the raw bytes represented by `000000000000000258`.

```json
{"m3ter_id": 7, "message": "000000000000000258<replace with 128 hex characters of signature>"}
```

With `HTTP_PORT=19000`, save the signed object as `reading.json` and post it to the local node:

```sh
curl -sS -H 'Content-Type: application/json' --data-binary @reading.json \
  http://127.0.0.1:19000/batch-payloads
```

The endpoint also accepts an array. A `202` response reports how many entries were `accepted`, `duplicates`, or `discarded`. Accepted readings are queued for proving. For public HTTPS, put a TLS proxy in front of the local endpoint. See the [nginx example](ops/test-prover.nginx.conf).

All three transports share a replay filter. It groups identical signed readings within each batch and checks a cache of up to 131,072 entries for up to two hours. Cache misses use one indexed PostgreSQL query per batch. Only the same meter ID, signed message and signature count as an exact replay. A different signature at the same total still goes through validation, so a rotated key can replace a stale signature. The worker rechecks signatures against finalized keys before proving.

The cache resets on restart or Rollup change. `GET /health` reports `replayHits.memory` and `replayHits.database` since startup. A duplicate response can outlive a commit. Retire a reading only once the finalized register reaches its total.

Use `./node pending` to compare queued readings with current registers. Use `./node logs worker` to follow a batch. The worker resumes saved proof requests after interruptions. If SP1 confirms that execution succeeded but proving failed, the worker can buy one replacement after rechecking the readings. If recovery needs operator review, `./node status` identifies the attempt. Back up PostgreSQL with `./node backup` and preserve the Docker `proofs` volume alongside it.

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

**Cutover.** Normal batches can continue on the parent while genesis is being proved. Before deployment, the command waits for active node work and checks for unresolved paid parent batches. It checks gas and balances, journals one signed Ethereum transaction in PostgreSQL, and pauses parent submissions. Once the canonical creation receipt is finalized and its fork event matches, a single database transaction switches the active address and reclassifies queued readings against the imported totals. The worker and ingestion API resolve that address automatically, including after restarts. A reverted deployment keeps the parent active. If the CLI disconnects after journaling, the worker resumes the same signed transaction. Back up the database and proofs volume together.

Owners must register their keys on the child before that meter’s readings can advance. Retained readings newer than the snapshot are rechecked against those keys. If a carried reading conflicts with a new reading at the same total, the valid signature under the child’s key wins. A displaced parent reading is archived. Readings already counted at genesis stay consumed. Existing proof archives stay associated with the parent. The node’s switch is local; other nodes and applications choose their own canonical address. The constructor imports all nonzero words in one creation transaction and needs the parent block within Ethereum’s block-hash history when the transaction lands.

The release manifest in `release/fork-rollup.json` pins the Rollup source revision and genesis verification key. Contributors can rebuild the guest using `./genesis/build-guest` with SP1 v6.3.1 and compare it with `release/genesis.elf`.

## Read the on-chain state

The Rollup packs four meters into each 32-byte storage word. For a meter ID, read `words(id / 4)` using integer division. If the slot is beyond `wordCount()`, the meter has zero state. In an allocated word, select the 64-bit lane at offset `64 * (id % 4)` from the least significant bit. The entire lane stores mWh. The contract also exposes `account(id)`.

Batch calldata contains sorted 36-byte records, each a four-byte slot and a 32-byte claim word. Both are big-endian. Zero lanes are omitted claims. The statement hashes `chainId[32] || rollup[20] || (slot[4] || claims[32] || keysHash[32]) ...` with Keccak-256. Each keysHash covers four concatenated keys in increasing meter ID order with 32 zero bytes for each omitted lane. See the [encoding fixture](fixtures/encoding.json).

Indexers should use `StateCommitted(bytes updates)`. This event contains the full resulting words in the same record format, including preserved registers. A fully covered batch succeeds silently. A direct submission must strictly advance its register.

## Optional Waku ingestion

Each prover may run its own Logos Delivery v0.41.1 Edge client and use public Filter peers. Configure the API's `WAKU_REST_URL` to reach that client's private REST endpoint from the API container. A Docker container's loopback refers to that container. A client on the same private Docker network can be reached by its service name. Use one reader per client because the received-event endpoint drains its cache.

```sh
logosdeliverynode --entry-layer=messaging --mode=Edge --preset=logos.test --reliability=false --rest=true --rest-address=127.0.0.1 --rest-port=8645
```

The example binds REST for a client running alongside the API in the same network namespace. Set `WAKU_CONTENT_TOPIC` consistently for the deployment (default `/m3tering/1/actions/raw`). Each message contains an eight-byte big-endian meter ID followed by up to 100 signed 73-byte readings for that meter. The API filters exact replays before checking signatures and cumulative totals. The Sepolia deployment uses the public `logos.test` preset on both ends. After processing a Waku batch, `GET /health` includes `wakuLastIngest` with its UTC time, Waku message hash, meter ID and counts of new, duplicate and discarded actions for the latest ingestion chunk. This field resets when the API restarts. The API reports its Waku state in `/health` and retries local edge failures independently of HTTPS and Streamr. A configured topic requires available Filter service peers. Publishers retain and resend pending actions until the finalized Rollup register advances. [Logos Delivery release](https://github.com/logos-messaging/logos-delivery/releases/tag/v0.41.1)
