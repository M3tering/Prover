# 🧮 M3tering Prover · Dénoncer

The prover verifies Ed25519 signatures over lifetime accounts and commits the greatest authenticated total for each meter to the [Rollup](https://github.com/M3tering/Rollup/tree/denoncer). The SP1 guest checks one signed maximum per claimed meter. An untrusted host cannot manufacture energy by repeating a reading.

## How a lifetime account advances

Format zero signs exactly nine bytes. Sign the byte `00` and the unsigned big-endian uint64 cumulative total in milliwatt-hours. The prefix is part of the signature. Later formats use different prefixes. The meter ID, transport and optional extensions are outside the signed bytes. Each meter needs a dedicated key tied to its ID in the Rollup. See the [test vector](fixtures/account.json).

For example, readings of 600, 1,250, 900 and 1,250 mWh settle to **1,024 mWh** (four counts of 256 mWh) in any order. The meter retains the precise cumulative total. At 2,000 mWh the account advances to 1,792 mWh. Hardware must persist its total across reboots. An erroneously signed high total cannot be rolled back through normal submissions.

The intake API authenticates readings before storage and discards any that cannot advance the settled account. PostgreSQL keeps the original signed mWh values as exact integers. At each run the scheduler checks finalized accounts and keys, selects one valid maximum per meter and applies the proving and transaction budgets. A cold node needs the Rollup, an Ethereum RPC and rebroadcast readings. The worker executes the guest locally before requesting a network proof.

### Overlapping submissions and key changes

Anyone can call `submitReading(id,message,r,s)` or operate an independent prover. Suppose a batch claims 102,400 mWh for meter 8 and 409,600 mWh for meter 9. While SP1 works, a direct submission raises meter 8 to 112,640 mWh. The proof still advances meter 9 to 409,600 mWh if its stored value is lower. The contract keeps 112,640 mWh for meter 8.

The host reads existing words to choose useful claims. It fetches signing-key proofs in groups of up to 64 at one finalized block. The guest verifies the Ethereum header, Rollup account and key storage paths, then checks each signature and takes the top seven bytes of the signed total as the raw count of 256 mWh units. The witness contains the chain ID, Rollup address, block height, RLP-encoded witness with shared trie nodes, then ordered meter records. Each record concatenates the ID (8 bytes), public key (32), signed message (9) and Ed25519 signature (64). The proof binds the anchor hash and claims. Previous account balances stay outside the statement.

The Rollup resolves the anchor hash using `BLOCKHASH` or the [EIP-2935](https://eips.ethereum.org/EIPS/eip-2935) history contract. Rotating or revoking a key marks that word with the block height. If the checkpoint is newer than the proof anchor, all four lanes in that word are skipped. Other words remain useful. First registration does not invalidate proofs. After a successful receipt the scheduler reconciles against finalized accounts on the next pass, leaving skipped readings eligible for revalidation.

The worker resumes partially covered proofs. An expired or replaced anchor, or complete coverage or skipping at finality, retires an unsubmitted attempt. Signed transactions still go through recovery. An ambiguous payment requires review.

### Batch capacity

A dense commitment targets **1,200 words with 4,800 signatures**. That is one signature for each of four distinct meters per word. One active meter per word gives 1,200 signatures at the same word limit. The HTTP batch size applies to one upload. The scheduler can combine readings from many uploads.

The default `glamsterdam-model` reserves 325,000 regular gas plus 13,700 per word. At 1,200 words that is 16,765,000 of the 16,777,216 regular gas cap. A new storage slot adds 97,920 state gas. With all words fresh and one possible array initialization, the model budgets 134,366,920 total gas, or 161,240,304 with 20% headroom. The default total ceiling is 170M. Use `GAS_SCHEDULE=current` for pre-repricing networks.

The host checks the block limit and probes the RPC gas ceiling. It tests the actual updates in a read-only simulation with a 356-byte placeholder proof and a loop spending about 260,000 gas in place of the verifier. That allowance runs inside the regular gas cap. The planner reduces the batch until the estimate plus remaining allowance and 20% total headroom fit. A 50M RPC ceiling allowed [366 fresh words in the Sepolia test](https://github.com/M3tering/Rollup/tree/0987547d1fc36352b795784d87bd6f95f60ae285/benchmarks). The final transaction is simulated with the real proof. Fee, balance and credit limits still apply.

The guest hashes and decodes each shared storage node once per witness. It still checks the root, every parent reference, the meter's exact path, the stored public key and the Ed25519 signature. Real tries can be deeper than the synthetic fixture. The worker measures each batch locally and budgets 10% above measured cycles and proving gas units (PGU). Both ceilings default to 2 billion. A higher PGU ceiling can allow a more expensive request. Set `MAX_PROOF_COST_WEI` to enforce a per-proof spending cap.

Existing installations retain explicit overrides. Review `MAX_PROVER_CYCLES`, `MAX_PROVER_PGU`, `MAX_ACTIONS`, `MAX_SLOTS` and the gas allowances in [.env.example](.env.example). The guest ELF and Rollup program key must match. Finish outstanding requests before changing the key. For large preflights, Compose allows 6 GiB of shared memory within an 8 GiB worker limit, allocated on demand. Hosts with less RAM can use the disk-backed overlay described in the configuration example. Leave space for the trace files and reduce the batch if necessary.

Run an offline execution without a wallet or proof purchase. Start with `8 4` for a smaller sample. The [guest workflow](.github/workflows/guest.yml) runs both sizes and checks that SP1 agrees with the host.

```sh
node ops/account-fixture.cjs 1200 4 | cargo run -q --release --locked -p m3tering-protocol --example anchor-fixture > /tmp/denoncer-accounts.json
SP1_ELF=release/program.elf WITNESS_FILE=/tmp/denoncer-accounts.json cargo run --release --locked -p m3tering-prover --features proving -- execute-fixture
```

## Start contributing

The accounting tests exercise signatures, reordering, duplicates and 256 mWh settlement boundaries locally. You can run them without a wallet, a database, or SP1 credits. With the Rust toolchain specified in [rust-toolchain.toml](rust-toolchain.toml), run these commands from a new checkout:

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

Setup saves credentials in a private `.env`. Paid operation needs ETH on the configured chain for commits and PROVE credits on SP1 for proof requests. The worker checks for eligible readings every 12 hours by default, measured from the end of each run. After a restart it honors the configured interval from the last completed batch. Unresolved paid attempts resume immediately. Set the interval and spending limits in `.env` and apply changes with `./node start`. The [configuration example](.env.example) lists the available settings. The Ethereum RPC must support finalized `eth_getProof`, hash-pinned calls and state overrides for `eth_call` and `eth_estimateGas`.

### Configure action intake

Configure only the paths this prover should receive from. An unset or blank value turns its path off. Apply changes with `docker compose up -d --no-deps api`.

| Receive using | Set in the prover's `.env` |
| --- | --- |
| Direct HTTPS | `HTTP_PORT` (host port, e.g. `19000`, behind your TLS proxy). When running directly with npm, set `PORT` instead. |
| Streamr | `STREAM_ID` (the publisher's stream ID) |
| Waku | `WAKU_REST_URL` (your Edge client's private REST endpoint) |

For a gossip-only prover, leave `HTTP_PORT` blank. The API omits `POST /batch-payloads` and binds its health listener to loopback inside the container. Run the health command above to see which paths are active. An empty stream ID or Waku URL skips the respective network client, even if credentials or a content topic are present. With all three paths off, the worker can still process previously queued readings.

### Send a reading

For identity lookup, `m3terId(key)` returns the original ID on this Rollup even after rotation or revocation. A fork starts with an empty registry. Provers authenticate the active nonzero `publicKey(id)` at the anchor block. Reverse lookup alone cannot authorize a reading or date a signature.

The M3ter NFT owner calls `setPublicKey(id, key)` on the Rollup before the first submission. Send a JSON object with a numeric `m3ter_id` and a hex string named `message`. This adapter concatenates the nine signed bytes and 64 signature bytes, ignoring any suffix. For a cumulative 1,250 mWh, sign the raw bytes represented by `0000000000000004e2`.

```json
{"m3ter_id": 7, "message": "0000000000000004e2<replace with 128 hex characters of signature>"}
```

With `HTTP_PORT=19000`, save the signed object as `reading.json` and post it to the local node:

```sh
curl -sS -H 'Content-Type: application/json' --data-binary @reading.json \
  http://127.0.0.1:19000/batch-payloads
```

The endpoint also accepts an array. A `202` response reports how many entries were `accepted`, `duplicates`, or `discarded`. Accepted readings are queued for proving. For public HTTPS, put a TLS proxy in front of the local endpoint. See the [nginx example](ops/test-prover.nginx.conf).

All three transports share a replay filter. It groups identical signed readings within each batch and checks a cache of up to 131,072 entries for up to two hours. Cache misses use one indexed PostgreSQL query per batch. Only the same meter ID, signed message and signature count as an exact replay. A different signature at the same total still goes through validation, so a rotated key can replace a stale signature. The worker rechecks signatures against finalized keys before proving.

The cache resets on restart or Rollup change. `GET /health` reports `replayHits.memory` and `replayHits.database` since startup. A duplicate response can outlive a commit. Retire a reading only once the finalized account reaches its total.

Use `./node pending` to compare queued readings with current accounts. Use `./node logs worker` to follow a batch. The worker resumes saved proof requests after interruptions. If SP1 confirms that execution succeeded but proving failed, the worker can buy one replacement after rechecking the readings. If recovery needs operator review, `./node status` identifies the attempt. Back up PostgreSQL with `./node backup` and preserve the Docker `proofs` volume alongside it.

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

**Independent fork rules.** Genesis authenticates the parent address, block hash, array length and indexed words. The CLI never asks the parent to approve a fork or report its payload format, account width or unit. The reference guest reads a dynamic array at storage slot 0. A different parent storage structure may need a different witness builder or genesis guest.

Use `--prove` to take the snapshot and proof to a child with its own transition rules. The bundled `--broadcast` path deploys the pinned Dénoncer child. It clears the top 32 checkpoint bits and interprets the remaining bits as four 56-bit counts of 256 mWh. It applies no conversion. If the parent used different units or packing, a child preserving physical energy must define and verify its conversion before adopting that state. Switching this node affects no other operator.

**Cutover.** Normal batches can continue on the parent while genesis is being proved. Before deployment, the command waits for active node work and checks for unresolved paid parent batches. It checks gas and balances, journals one signed Ethereum transaction in PostgreSQL, and pauses parent submissions. Once the canonical creation receipt is finalized and its fork event matches, a single database transaction switches the active address and reclassifies queued readings against the imported totals. The worker and ingestion API resolve that address automatically, including after restarts. A reverted deployment keeps the parent active. If the CLI disconnects after journaling, the worker resumes the same signed transaction. Back up the database and proofs volume together.

Owners must register their keys on the child before that meter’s readings can advance. Retained readings newer than the snapshot are rechecked against those keys. If a carried reading conflicts with a new reading at the same total, the valid signature under the child’s key wins. A displaced parent reading is archived. Readings already counted at genesis stay consumed. Existing proof archives stay associated with the parent. The node’s switch is local; other nodes and applications choose their own canonical address. The constructor authenticates all nonzero parent words, clears the key checkpoints and imports only the four packed accounts per word in one creation transaction and needs the parent block within Ethereum’s block-hash history when the transaction lands.

The release manifest in `release/fork-rollup.json` pins the Rollup source revision and genesis verification key. Contributors can rebuild the guest using `./genesis/build-guest` with SP1 v6.3.1 and compare it with `release/genesis.elf`.

## Read the on-chain state

The Rollup packs four meters into each 32-byte storage word. For a meter ID, read `words(id / 4)` using integer division. If the slot is beyond `wordCount()`, the meter has zero state. In an allocated word, select the 56-bit lane at offset `56 * (id % 4)` from the least significant bit. The high 32 bits hold the key checkpoint. Each raw count represents 256 mWh. Multiply the extracted lane by 256 using an exact integer type. The contract already performs this conversion for `account(id)`, which returns settled mWh. The low eight signed bits remain in the meter's cumulative total.

Check `FORMAT() == 0`, `ACCOUNT_BITS() == 56` and `ACCOUNT_UNIT_MWH() == 256` before using this layout. A whole-Wh deployment has the same lane width but a different scale. Use a matching new deployment and a separate queue. Revalidate retained signed readings against the enrolled keys. These checks apply to ordinary intake and proving. Fork exports authenticate raw storage independently.

`commitState(uint64 anchor, bytes updates, bytes proof)` takes sorted 32-byte records. Each record is a four-byte slot and 28 bytes of claims in big-endian order, with meter lane zero on the right. Zero lanes are omitted claims. The statement hashes `chainId[32] || rollup[20] || anchorHash[32] || updates` with Keccak-256. See the [encoding fixture](fixtures/encoding.json).

Indexers should use `StateCommitted(bytes updates)`. This event contains **36-byte** records with the slot and full resulting word, including preserved accounts and the checkpoint. A fully covered or skipped batch succeeds silently. Key changes emit `KeyChanged` separately. A direct submission must strictly advance its account.

## Optional Waku ingestion

Each prover may run its own Logos Delivery v0.41.1 Edge client and use public Filter peers. Configure the API's `WAKU_REST_URL` to reach that client's private REST endpoint from the API container. A Docker container's loopback refers to that container. A client on the same private Docker network can be reached by its service name. Use one reader per client because the received-event endpoint drains its cache.

```sh
logosdeliverynode --entry-layer=messaging --mode=Edge --preset=logos.test --reliability=false --rest=true --rest-address=127.0.0.1 --rest-port=8645
```

The example binds REST for a client running alongside the API in the same network namespace. Set `WAKU_CONTENT_TOPIC` consistently for the deployment (default `/m3tering/1/actions/raw`). Each message contains an eight-byte big-endian meter ID followed by up to 100 signed 73-byte readings for that meter. The API filters exact replays before checking signatures and cumulative totals. The Sepolia deployment uses the public `logos.test` preset on both ends. After processing a Waku batch, `GET /health` includes `wakuLastIngest` with its UTC time, Waku message hash, meter ID and counts of new, duplicate and discarded actions for the latest ingestion chunk. This field resets when the API restarts. The API reports its Waku state in `/health` and retries local edge failures independently of HTTPS and Streamr. A configured topic requires available Filter service peers. Publishers retain and resend pending actions until the finalized Rollup account advances. [Logos Delivery release](https://github.com/logos-messaging/logos-delivery/releases/tag/v0.41.1)
