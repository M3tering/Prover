# M3tering Prover 🐻‍❄️

The M3tering Prover takes signed energy readings from meters and commits their cumulative watt-hours and nonces to Ethereum. The API validates incoming readings and queues them in PostgreSQL. The worker groups consecutive readings, executes the accounting program locally, requests a Groth16 proof from the SP1 network, and submits the verified update to the [M3tering Rollup](https://github.com/M3tering/Rollup/tree/propter-polar-bear). Other contracts can read the resulting state directly from the Rollup.

## Run a node

Install Docker with Compose. The setup wizard defaults to Sepolia. Have the Rollup address, an Ethereum RPC URL, a submission wallet, and an SP1 account ready. The RPC must support block-hash-pinned `eth_call` (EIP-1898) and state overrides for `eth_estimateGas`. Paid proving requires ETH for the commit and PROVE credits on SP1.

```sh
git clone --branch propter-polar-bear https://github.com/M3tering/Prover.git
cd Prover
./node setup
./node start
./node status
curl -fsS http://127.0.0.1:19000/health
```

Setup writes a private `.env`. You can enable ingestion first and turn on paid work later with `PROVING_ENABLED=true`. Run `./node start` after editing configuration. Set `STREAM_ID` to subscribe to Streamr, and `STREAMR_PRIVATE_KEY` if that subscription needs an authenticated identity. Only the worker receives the Ethereum and SP1 spending keys.

The API listens on loopback port 19000 by default. To accept public HTTPS, point your hostname at the server, install a TLS certificate, and proxy requests to that port. See the [nginx example](ops/test-prover.nginx.conf). Each database belongs to one chain and Rollup. Run one worker per deployment and submission wallet.

## Submit a reading

The M3ter NFT owner registers the meter's 32-byte Ed25519 public key with `setPublicKey(id, key)` on the Rollup. A fresh meter starts at nonce 1. Send one JSON object or an array to `POST /batch-payloads`, or publish the same JSON to the configured Streamr stream.

| JSON field | Encoding |
| --- | --- |
| `m3ter_id` | Numeric meter ID |
| `message` | Hex encoding of the 4-byte nonce, 4-byte energy in milliwatt-hours, then the 64-byte Ed25519 signature |

Both integers are unsigned and big-endian. Sign the first eight **raw bytes**. For nonce 1 and 600 mWh, those bytes are `0000000100000258`. Append the signature in hex. The API accepts an optional `0x` prefix and ignores data after the first 72 bytes. The signature covers only nonce and energy. Use a fresh signing key when resetting a production meter to nonce 1 to prevent replay of historical readings.

```sh
# reading.json contains {"m3ter_id":7,"message":"<signed reading in hex>"}
curl -sS -H 'Content-Type: application/json' --data-binary @reading.json \
  http://127.0.0.1:19000/batch-payloads
```

| HTTP status | Meaning |
| --- | --- |
| 202 | Read the `accepted`, `duplicates`, and `discarded` counts. A batch can have zero accepted readings. |
| 400 / 413 | Correct malformed JSON or split the request. Limits are 256 KiB and, by default, 1,000 entries. |
| 429 / 503 | The API is busy or a dependency is unavailable. Retry the same readings. |

The first valid reading stored for a given meter and nonce wins. An identical retry counts as a duplicate while queued. A conflicting reading, invalid signature, or already-consumed nonce is discarded individually. Higher nonces can wait in the queue until their predecessors arrive. Other meters can continue.

## Operate the worker

The worker checks the queue on startup and again after each run. The default delay is 12 hours (`PROVE_INTERVAL_SECONDS=43200`). It checks finalized meter state for queue eligibility, then checks current words and keys before buying a proof. Before submission it verifies the returned proof, simulates the transaction, and checks gas and ETH funding again.

| Command | Use |
| --- | --- |
| `./node status` | Show service and worker status. |
| `./node gaps` or `./node gaps --json` | Compare stored nonces with on-chain state. Missing ranges are inclusive and end at each meter's highest received nonce. RPC or database failures exit nonzero. |
| `./node logs api` / `./node logs worker` | Follow ingestion or batch activity. |
| `./node network` | Read the SP1 credit balance and current quote. |
| `./node plan` | Plan a batch from eligible queue entries without purchasing a proof. |
| `./node backup` | Back up PostgreSQL to `backups/`. Back up the Compose `proofs` volume separately and restore both together. |
| `./node stop` | Stop services and keep volumes. `docker compose down -v` deletes the volumes. |

### Recovery

Each attempt has a directory under `/data/batches/` in the worker's `proofs` volume. Use `host.log` for diagnostics, `request.json` for the SP1 Explorer request ID, and `receipt.json` for the Ethereum transaction hash.

| Situation | Worker behavior |
| --- | --- |
| Pending SP1 request, timeout, or RPC outage | Retains the saved attempt and checks it again. |
| SP1 confirms successful execution followed by a terminal proving failure | Checks the public-values hash against the saved statement and records the decision in `terminal-failure.json`. If readings are still pending, it refreshes the queue and allows one paid replacement under the configured limits. Its records live in `replacement/` inside the original directory. |
| Original readings already committed | Records the attempt as superseded. |
| Saved proof or signed Ethereum transaction | Revalidates the proof or recovers the saved transaction. A confirmed canonical receipt lets the host mark the selected actions consumed. |
| Paid marker without a request ID, or terminal failure of the replacement | Pauses new purchases for operator review. Check `./node status`, the batch records, and SP1 history before acting. |

The replacement allowance survives restarts. SP1 selects the prover through its auction. Keep failed attempts for audit. To resume a known paid attempt directly, run `./node recover /data/batches/BATCH_DIRECTORY`, using its `replacement/` subdirectory when recovering the replacement.

### Capacity and cost

`MAX_ACTIONS` limits meter readings. `MAX_SLOTS` limits changed storage words. Hundreds of actions from one meter can update a single word, so the two limits address different costs. Local preflight measures execution cycles and prover gas units (PGU) with 10% headroom. The scheduler can halve the action cap on a local admission failure before purchase.

Set `MAX_PRICE_PER_PGU` to a numeric ceiling or `auto` for SP1's quoted maximum. `MAX_PROOF_COST_WEI` caps the cost **per request** in PROVE wei. Ethereum fees and wallet reserves have separate settings. See the [configuration example](.env.example).

With the default 15 million gas budgets, 1.5 million fixed allowance, 12,000 overhead per word, and 20% headroom, the host uses these planning ceilings:

| Configured gas model | All words previously nonzero | All words previously zero |
| --- | ---: | ---: |
| `current` | 647 | 322 |
| `glamsterdam-model` | 454 | 90 |

Mixed batches use the individual costs of fresh and reused words. The second row is a configurable forecast. Live gas estimates, block limits, and funding can reduce the admitted batch. See the [budget implementation](host/src/budget.rs).

Local SP1 execution needs RAM and shared memory even when the network generates the proof. Compose defaults to a 4 GB worker memory limit and a 1 GB shared-memory ceiling. On Linux, set `COMPOSE_FILE=compose.yaml:compose.disk-preflight.yaml` in `.env` to use disk-backed trace storage. Monitor free space on Docker's data filesystem. A [measured preflight](benchmarks/preflight-disk-2680.json) handled 2,680 signed actions sharing one word with a 2 GB worker limit.

## Protocol reference

Meter `id` occupies slot `id / 4` (integer division) and lane `id % 4`, counting from the least significant bits. Each 64-bit lane packs a **40-bit Wh account** below a **24-bit nonce**. The guest verifies consecutive signatures and sums the accepted mWh per meter. It adds `floor(sum_mWh / 1000)` to the account once per commit. Two 600 mWh readings in one commit add 1 Wh. In separate commits they add 0 Wh each. Both readings advance the nonce. The guest rejects field overflow and preserves untouched lanes.

`commitState(bytes updates, bytes proof)` takes one 36-byte record per changed word, sorted by strictly increasing slot. Each record contains a 4-byte big-endian slot and its full 32-byte big-endian replacement. On success the Rollup emits the same bytes in `StateCommitted(bytes updates)`.

The guest commits a single 32-byte public value, `keccak256(transcript)`. The transcript concatenates these fields without padding:

```text
chainId[32] || rollupAddress[20] ||
(slot[4] || oldWord[32] || newWord[32] || usedKeysHash[32]) for each changed slot
```

The key hash is Keccak-256 over four 32-byte entries in lane order, with the current public key for each changed lane and zero for each unchanged lane. The Rollup reconstructs the transcript from live storage, writes the replacements, and calls the verifier. A verification failure reverts the entire update. Another commit changing a touched word, or rotation of a used key, invalidates a pending proof. Disjoint words can advance independently. See the [transition code](lib/src/transition.rs) and [encoding fixture](fixtures/encoding.json).

## Build and contribute

| Directory | Contents |
| --- | --- |
| [lib](lib) and [program](program) | Shared accounting and wire format, and the SP1 guest that commits the transition. |
| [host](host) | Batch planning, preflight, proof requests, and Ethereum submission. |
| [streamr-client](streamr-client) | HTTP and Streamr ingestion, database migrations, scheduling, and recovery. |
| [release](release) and [fixtures](fixtures) | Packaged guest ELF, verification key manifest, and reproducible test inputs. |

The [image workflow](.github/workflows/images.yml) builds Linux amd64 worker and API images. `./node update` pulls the configured images. For reproducible deployments pin `PROVER_IMAGE` and `API_IMAGE` by digest. To compile both locally, use `./node build`.

The workspace pins Rust 1.99.1 and SP1 6.3.1. Install the matching Succinct toolchain, protobuf compiler and development headers, pkg-config, and OpenSSL development headers for a native build. Run the following from the repository root:

```sh
npm ci --prefix streamr-client
npm test --prefix streamr-client
node --test ops/test/*.test.cjs
cargo fmt --all -- --check
cargo test --locked -p m3tering-protocol -p m3tering-prover
./ops/build-guest
SP1_ELF=elf/m3tering-program WITNESS_FILE=fixtures/input.json \
  cargo run --locked -p m3tering-prover --features proving -- execute-fixture
```

The PostgreSQL integration test requires `TEST_DATABASE_URL` pointing to a **disposable test database**. It truncates the queue table. The guest fixture runs locally without a proof purchase.

For a standalone host invocation, export configuration in the shell, set a unique `OUTPUT_DIR`, and choose either `DATABASE_URL` (migrated queue with ready actions) or `ACTIONS_FILE` (JSON keyed by meter ID, with ordered arrays of eight-byte `message` and 64-byte `signature` hex strings). Run `cargo run --locked -p m3tering-prover -- plan` to inspect the transition. Use `cargo run --locked -p m3tering-prover --features proving -- run` to purchase and submit after preflight.

When changing the guest, rebuild with [ops/build-guest](ops/build-guest), replace `release/program.elf`, regenerate `release/program.sha256`, and update `release/program-build.json` and the deployed program key. [Protocol CI](.github/workflows/test.yml) compares the rebuilt ELF and verification key with the release. For wire changes, regenerate fixtures with `FIXTURE_DIR="$PWD/fixtures" cargo test --locked -p m3tering-protocol --test protocol end_to_end_and_export` and synchronize `fixtures/encoding.json` with the Rollup's `test/fixtures/statement.json`.
