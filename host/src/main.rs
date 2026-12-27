mod anchor;
mod budget;
mod fork;
use alloy::{
    eips::Encodable2718,
    network::{EthereumWallet, TransactionBuilder},
    providers::{Provider, ProviderBuilder},
    rpc::types::TransactionRequest,
    signers::local::PrivateKeySigner,
};
use alloy_primitives::{keccak256, Address, Bytes, B256, U256};
use alloy_sol_types::{sol, SolCall};
use anyhow::{anyhow, bail, ensure, Context, Result};
use fs2::FileExt;
use m3tering_protocol::transition::{self, Input, Transition};
use m3tering_protocol::SignedAction;
use serde_json::{json, Value};
use std::{
    collections::{BTreeMap, BTreeSet},
    path::Path,
    str::FromStr,
};

sol! { function commitState(uint64 anchor, bytes updates, bytes proof); }
#[derive(Clone)]
struct Rpc {
    url: String,
    client: reqwest::Client,
}
impl Rpc {
    async fn call(&self, method: &str, params: Value) -> Result<Value> {
        // Do not log URLs: they may embed credentials.
        let response = self
            .client
            .post(&self.url)
            .json(&json!({"jsonrpc":"2.0","id":1,"method":method,"params":params}))
            .send()
            .await
            .map_err(|_| anyhow!("RPC transport failed"))?;
        ensure!(
            response.status().is_success(),
            "RPC HTTP error {}",
            response.status()
        );
        let v: Value = response.json().await?;
        if let Some(e) = v.get("error") {
            bail!("{method}: {e}");
        }
        v.get("result")
            .cloned()
            .filter(|v| !v.is_null())
            .ok_or_else(|| anyhow!("{method}: missing result"))
    }
    async fn view(&self, to: Address, name: &str, block: Value) -> Result<U256> {
        let data = format!(
            "0x{}",
            hex::encode(&keccak256(format!("{name}()")).as_slice()[..4])
        );
        quantity(
            &self
                .call("eth_call", json!([{"to":to,"data":data},block]))
                .await?,
        )
    }
    async fn view_arg(
        &self,
        to: Address,
        signature: &str,
        arg: U256,
        block: Value,
    ) -> Result<U256> {
        let mut data = keccak256(signature).as_slice()[..4].to_vec();
        data.extend(arg.to_be_bytes::<32>());
        quantity(
            &self
                .call(
                    "eth_call",
                    json!([{"to":to,"data":format!("0x{}",hex::encode(data))},block]),
                )
                .await?,
        )
    }
}
fn quantity(value: &Value) -> Result<U256> {
    U256::from_str(
        value
            .as_str()
            .ok_or_else(|| anyhow!("expected hex quantity"))?,
    )
    .map_err(Into::into)
}
fn env_u64(name: &str, default: u64) -> Result<u64> {
    Ok(std::env::var(name)
        .map(|s| s.parse())
        .unwrap_or(Ok(default))?)
}
fn required(name: &str) -> Result<String> {
    std::env::var(name).with_context(|| format!("set {name}"))
}
fn budget(block_limit: u64) -> Result<budget::Budget> {
    let post_repricing = match std::env::var("GAS_SCHEDULE").as_deref() {
        Ok("glamsterdam-model") | Err(_) => true,
        Ok("current") => false,
        _ => bail!("GAS_SCHEDULE must be current or glamsterdam-model"),
    };
    let mut b = budget::Budget::defaults(post_repricing);
    // Compose leaves schedule-dependent settings empty unless overridden.
    let setting = |name: &str, default| -> Result<u64> {
        match std::env::var(name) {
            Ok(value) if !value.is_empty() => {
                value.parse().with_context(|| format!("invalid {name}"))
            }
            _ => Ok(default),
        }
    };
    b.execution_limit = env_u64("EXECUTION_GAS_BUDGET", b.execution_limit)?
        .min(b.execution_limit)
        .min(block_limit);
    b.total_limit = setting("TOTAL_GAS_BUDGET", b.total_limit)?
        .min(block_limit)
        .min(if post_repricing {
            u32::MAX as u64
        } else {
            b.execution_limit
        });
    b.fixed_execution = setting("FIXED_EXECUTION_ALLOWANCE", b.fixed_execution)?;
    b.per_word_overhead = setting("PER_WORD_OVERHEAD_ALLOWANCE", b.per_word_overhead)?;
    Ok(b)
}
async fn actions() -> Result<BTreeMap<u64, Vec<SignedAction>>> {
    if let Ok(path) = std::env::var("ACTIONS_FILE") {
        return Ok(serde_json::from_slice(&std::fs::read(path)?)?);
    }
    let (client, connection) =
        tokio_postgres::connect(&required("DATABASE_URL")?, tokio_postgres::NoTls).await?;
    tokio::spawn(async move {
        if let Err(e) = connection.await {
            eprintln!("database connection: {e}");
        }
    });
    let limit = i64::try_from(env_u64("MAX_ACTIONS", 10_000)?)?;
    let rows=client.query("SELECT m3ter_id,message,signature FROM m3ter_payloads WHERE is_verified = false AND queue_status = 'ready' ORDER BY m3ter_id,energy DESC,id LIMIT $1",&[&limit]).await?;
    let mut result = BTreeMap::<u64, Vec<SignedAction>>::new();
    for row in rows {
        let id: i64 = row.get(0);
        result
            .entry(u64::try_from(id)?)
            .or_default()
            .push(SignedAction {
                message: row.get(1),
                signature: row.get(2),
            });
    }
    Ok(result)
}
async fn plan(rpc: &Rpc, rollup: Address) -> Result<(Input, Transition, budget::Budget)> {
    let mut pending = actions().await?;
    let mut remaining = usize::try_from(env_u64("MAX_ACTIONS", 10000)?)?;
    pending.retain(|_, a| {
        a.truncate(remaining);
        remaining -= a.len();
        !a.is_empty()
    });
    let max = usize::try_from(env_u64("MAX_SLOTS", 4096)?)?;
    ensure!(max > 0 && max <= 4096, "invalid MAX_SLOTS");
    let indices: BTreeSet<u64> = pending.keys().map(|m| m / 4).collect();
    let head = rpc
        .call("eth_getBlockByNumber", json!(["finalized", false]))
        .await?;
    let read_hash: B256 = serde_json::from_value(head["hash"].clone())?;
    let tag = json!({"blockHash":read_hash,"requireCanonical":true});
    let chain_id = quantity(&rpc.call("eth_chainId", json!([])).await?)?;
    let mut b = budget(quantity(&head["gasLimit"])?.try_into()?)?;
    ensure!(
        rpc.view(rollup, "ACCOUNT_BITS", tag.clone()).await? == U256::from(56)
            && rpc.view(rollup, "FORMAT", tag.clone()).await?.is_zero()
            && rpc.view(rollup, "ACCOUNT_UNIT_MWH", tag.clone()).await?
                == U256::from(transition::ACCOUNT_UNIT_MWH),
        "incompatible Rollup"
    );
    // A provider can impose a smaller simulation ceiling than the block gas limit.
    // Probe GAS using an ephemeral override. Reserve headroom under this ceiling too.
    if b.total_limit > b.execution_limit {
        let gas=rpc.call("eth_call",json!([
            {"to":rollup,"gas":format!("0x{:x}",b.total_limit)},"latest",{format!("{rollup}"):{"code":"0x5a5f5260205ff3"}}
        ])).await?;
        let available: u64 = quantity(&gas)?.try_into()?;
        ensure!(available > 0, "RPC must support eth_call code overrides");
        b.total_limit = b.total_limit.min(available);
    }
    println!("Conservative gas admission: at most {} reused words or {} fresh words (before MAX_SLOTS/action limits)", b.max_homogeneous(false,4096), b.max_homogeneous(true,4096));
    let mut keys = BTreeMap::new();
    let mut costs = Vec::new();
    let word_count = rpc.view(rollup, "wordCount", tag.clone()).await?;
    ensure!(
        indices.iter().all(|i| *i <= transition::MAX_SLOT),
        "id exceeds uint32 slot"
    );
    for slot in indices {
        if keys.len() == max {
            break;
        }
        let old = if U256::from(slot) < word_count {
            rpc.view_arg(rollup, "words(uint256)", U256::from(slot), tag.clone())
                .await?
        } else {
            U256::ZERO
        };
        // Old words guide admission only. A competing update cannot invalidate a claim.
        let mut useful = false;
        for lane in 0..4 {
            let id = slot * 4 + lane;
            if let Some(readings) = pending.get(&id) {
                if readings.iter().any(|a| {
                    m3tering_protocol::accounting::total(&a.message)
                        .is_ok_and(|value| transition::units(value) > transition::unpack(old, lane))
                }) {
                    useful = true;
                } else {
                    pending.remove(&id);
                }
            }
        }
        if !useful {
            continue;
        }
        costs.push(old);
        if !b.fits(&costs) {
            costs.pop();
            break;
        }
        keys.insert(slot, [B256::ZERO; 4]);
    }
    pending.retain(|m, _| keys.contains_key(&(m / 4)));
    ensure!(!pending.is_empty(), "no actions fit gas budgets");
    let anchor = anchor::capture(
        rpc,
        &head,
        rollup,
        pending.keys().copied().collect(),
        &mut keys,
    )
    .await?;
    let mut input = Input {
        anchor,
        chain_id,
        rollup,
        keys,
        actions: pending,
    };
    let mut t = transition::execute(&input).map_err(|e| anyhow!(e))?;
    ensure!(!t.updates.is_empty(), "no eligible state transitions");
    // Measure slot-writing cost on the actual target fork before buying a proof.
    // The verifier override is confined to the read-only gas simulation.
    let mut low = 0usize;
    let mut high = t.updates.len();
    // The conservative plan usually fits in full. Only bisect after a failed estimate.
    let mut count = high;
    while low < high {
        let payload = &t.payload[..count * 32];
        let fits = estimate_update_gas(rpc, rollup, input.anchor.number, payload, b)
            .await
            .is_ok_and(|gas| gas <= b.total_limit);
        if fits {
            low = count;
        } else {
            high = count - 1;
        }
        count = (low + high + 1) / 2;
    }
    ensure!(low > 0, "live gas admission failed: RPC must support eth_estimateGas state overrides and at least one slot must fit");
    if low < t.updates.len() {
        let last = t.updates[low - 1].slot;
        input.actions.retain(|id, _| id / 4 <= last);
        input.anchor.storage.retain(|id, _| id / 4 <= last);
        input.keys.retain(|slot, _| *slot <= last);
        t = transition::execute(&input).map_err(|e| anyhow!(e))?;
    }
    println!(
        "Planned {} words, {} packed payload bytes, 32 public-value bytes",
        t.updates.len(),
        t.payload.len()
    );
    Ok((input, t, b))
}
async fn estimate_update_gas(
    rpc: &Rpc,
    rollup: Address,
    anchor: u64,
    payload: &[u8],
    b: budget::Budget,
) -> Result<u64> {
    let verifier = rpc
        .view(rollup, "VERIFIER", json!("latest"))
        .await?
        .to_be_bytes::<32>();
    let verifier = Address::from_slice(&verifier[12..]);
    let data = commitStateCall {
        anchor,
        updates: payload.to_vec().into(),
        proof: vec![255u8; 356].into(),
    }
    .abi_encode();
    // Spend the verifier allowance inside the EVM so the regular-gas cap
    // applies even when tx.gas includes a large state-gas budget. PUSH2 10000,
    // loop: JUMPDEST PUSH1 1 SWAP1 SUB DUP1 PUSH1 3 JUMPI, POP STOP.
    // 10,000 x 26 gas plus setup on Sepolia vs ~229k for the measured route.
    let (code, extra) = if b.post_repricing {
        (
            "0x6127105b60019003806003575000",
            b.fixed_execution.saturating_sub(260_000),
        )
    } else {
        ("0x00", b.fixed_execution)
    };
    let overrides = json!({format!("{verifier}"): {"code":code}});
    let estimate = rpc.call("eth_estimateGas", json!([
        {"to":rollup,"data":format!("0x{}",hex::encode(data)),"gas":format!("0x{:x}",b.total_limit)}, "latest", overrides
    ])).await?;
    let measured: u64 = quantity(&estimate)?.try_into()?;
    measured
        .checked_add(extra)
        .and_then(budget::padded)
        .context("gas estimate overflow")
}
async fn preflight(rpc: &Rpc, input: &Input, t: &Transition) -> Result<()> {
    let head = rpc
        .call("eth_getBlockByNumber", json!(["latest", false]))
        .await?;
    let tag = json!({"blockHash":head["hash"],"requireCanonical":true});
    let word_count = rpc.view(input.rollup, "wordCount", tag.clone()).await?;
    ensure!(
        quantity(&rpc.call("eth_chainId", json!([])).await?)? == input.chain_id,
        "chain changed"
    );
    let height: u64 = quantity(&head["number"])?.try_into()?;
    ensure!(
        height >= input.anchor.number && height - input.anchor.number < 8191,
        "anchor expired"
    );
    let canonical = rpc
        .call(
            "eth_getBlockByNumber",
            json!([format!("0x{:x}", input.anchor.number), false]),
        )
        .await?;
    ensure!(
        serde_json::from_value::<B256>(canonical["hash"].clone())?
            == keccak256(&input.anchor.header),
        "anchor reorged"
    );
    for u in &t.updates {
        let current = if U256::from(u.slot) < word_count {
            rpc.view_arg(
                input.rollup,
                "words(uint256)",
                U256::from(u.slot),
                tag.clone(),
            )
            .await?
        } else {
            U256::ZERO
        };
        if (current >> 224usize) <= U256::from(input.anchor.number)
            && (0..4)
                .any(|lane| transition::unpack(u.claims, lane) > transition::unpack(current, lane))
        {
            return Ok(());
        }
    }
    bail!("all claims covered or checkpointed")
}
async fn funding(rpc: &Rpc, signer: Address, gas: u64) -> Result<(u128, u128)> {
    let max_fee: u128 = required("MAX_FEE_PER_GAS_WEI")?.parse()?;
    let priority: u128 = required("MAX_PRIORITY_FEE_PER_GAS_WEI")?.parse()?;
    ensure!(priority <= max_fee, "priority fee exceeds max fee");
    let head = rpc
        .call("eth_getBlockByNumber", json!(["latest", false]))
        .await?;
    let base: u128 = quantity(&head["baseFeePerGas"])?.try_into()?;
    ensure!(
        base.checked_add(priority).is_some_and(|f| f <= max_fee),
        "fee cap below current base fee + priority"
    );
    let balance = quantity(
        &rpc.call("eth_getBalance", json!([signer, "pending"]))
            .await?,
    )?;
    let reserve = U256::from_str(&std::env::var("ETH_RESERVE_WEI").unwrap_or_else(|_| "0".into()))?;
    budget::require_funding(balance, gas, max_fee, reserve)?;
    Ok((max_fee, priority))
}
#[cfg(feature = "proving")]
async fn network_client() -> Result<sp1_sdk::NetworkProver> {
    use sp1_sdk::{
        network::{signer::NetworkSigner, NetworkMode},
        ProverClient,
    };
    let network_key = required("SP1_PRIVATE_KEY")?;
    let network_signer = NetworkSigner::local(&network_key)?;
    Ok(ProverClient::builder()
        .network_for(NetworkMode::Mainnet)
        .signer(network_signer)
        .build()
        .await)
}

#[cfg(feature = "proving")]
async fn network_proof(
    client: &sp1_sdk::NetworkProver,
    pk: &sp1_sdk::SP1ProvingKey,
    elf: sp1_sdk::Elf,
    stdin: sp1_sdk::SP1Stdin,
    expected: &[u8],
    out: &Path,
    is_batch: bool,
    before_purchase: impl std::future::Future<Output = Result<()>>,
) -> Result<sp1_sdk::SP1ProofWithPublicValues> {
    use sp1_sdk::{HashableKey, ProveRequest, Prover, ProvingKey, SP1ProofMode};
    let timeout = Some(std::time::Duration::from_secs(env_u64(
        "PROOF_TIMEOUT_SECONDS",
        3600,
    )?));
    let proof = if out.join("proof.bin").exists() {
        sp1_sdk::SP1ProofWithPublicValues::load(out.join("proof.bin"))?
    } else if out.join("request.json").exists() {
        let saved: Value = serde_json::from_slice(&std::fs::read(out.join("request.json"))?)?;
        let request_id = B256::from_str(
            saved["request_id"]
                .as_str()
                .context("missing SP1 request ID")?,
        )?;
        client.wait_proof(request_id, timeout, None).await?
    } else {
        ensure!(
            !out.join("paid-attempt.json").exists(),
            "ambiguous paid request: inspect network history before any new request"
        );
        // Execute locally before requesting a paid proof. Compare complete public values.
        let execution = client
            .execute(elf, stdin.clone())
            .cycle_limit(env_u64("MAX_PROVER_CYCLES", 2_000_000_000)?)
            .calculate_gas(true)
            .await;
        if let Err(error) = &execution {
            if is_batch && error.to_string().contains("exceeded cycle limit") {
                durable_json(
                    &out.join("reduce-batch.json"),
                    &json!({"reason":"cycle limit"}),
                )?;
            }
        }
        let (public, report) = execution?;
        ensure!(
            public.as_slice() == expected,
            "guest/host statement mismatch"
        );
        let (cycles, pgu) = padded_work(report.total_instruction_count(), report.gas())?;
        if !within_proving_budget(cycles, pgu)? {
            if is_batch {
                durable_json(
                    &out.join("reduce-batch.json"),
                    &json!({"reason":"cycle/PGU admission"}),
                )?;
            }
            bail!("batch exceeds configured proving budget; reduce action count before purchasing");
        }
        let params = client
            .get_proof_request_params(SP1ProofMode::Groth16)
            .await?;
        let params = match params {
            sp1_sdk::network::proto::GetProofRequestParamsResponse::Auction(p) => p,
            _ => bail!("network does not provide auction prices"),
        };
        let price = match std::env::var("MAX_PRICE_PER_PGU").as_deref() {
            Ok("auto") => params.max_price_per_pgu.parse::<u64>()?,
            Ok(value) => value.parse::<u64>()?,
            Err(_) => bail!("set MAX_PRICE_PER_PGU to auto or an explicit PROVE-wei cap"),
        };
        ensure!(
            params.tick_size == 0 || price % params.tick_size == 0,
            "MAX_PRICE_PER_PGU must be a multiple of the auction tick"
        );
        let base = params.base_fee.parse::<u64>()?;
        let reserve = U256::from_str(&required("SP1_CREDIT_RESERVE_WEI")?)?;
        let cost = U256::from(pgu)
            .checked_mul(U256::from(price))
            .and_then(|x| x.checked_add(U256::from(base)))
            .and_then(|x| x.checked_add(reserve))
            .ok_or_else(|| anyhow!("credit cost overflow"))?;
        ensure!(
            client.get_balance().await? >= cost,
            "insufficient SP1 network credits (PROVE wei)"
        );
        if let Ok(cap) = std::env::var("MAX_PROOF_COST_WEI") {
            if !cap.is_empty() {
                let cap = U256::from_str(&cap)?;
                ensure!(
                    cost.checked_sub(reserve).is_some_and(|v| v <= cap),
                    "proof quote exceeds MAX_PROOF_COST_WEI"
                );
            }
        }
        before_purchase.await?;
        // Durable marker BEFORE any paid request. An ambiguous failure pauses the scheduler,
        // including after a restart, instead of buying the same proof again.
        let marker = std::fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(out.join("paid-attempt.json"))?;
        serde_json::to_writer_pretty(
            &marker,
            &json!({"cycles":cycles,"pgu":pgu,"price_per_pgu":price,"maximum_cost_wei":cost.checked_sub(reserve),"program_vkey":pk.verifying_key().bytes32()}),
        )?;
        marker.sync_all()?;
        let request_id = client
            .prove(pk, stdin)
            .groth16()
            .cycle_limit(cycles)
            .gas_limit(pgu)
            .max_price_per_pgu(price)
            .timeout(std::time::Duration::from_secs(env_u64(
                "PROOF_TIMEOUT_SECONDS",
                3600,
            )?))
            .request()
            .await?;
        durable_json(
            &out.join("request.json"),
            &json!({"request_id": request_id}),
        )?;
        client.wait_proof(request_id, timeout, None).await?
    };
    client.verify(&proof, pk.verifying_key(), None)?;
    ensure!(
        proof.public_values.as_slice() == expected,
        "proof statement mismatch"
    );
    if !out.join("proof.bin").exists() {
        let temporary = out.join("proof.bin.tmp");
        proof.save(&temporary)?;
        std::fs::File::open(&temporary)?.sync_all()?;
        std::fs::rename(&temporary, out.join("proof.bin"))?;
        std::fs::File::open(out)?.sync_all()?;
    }
    Ok(proof)
}
#[cfg(feature = "proving")]
async fn prove_and_send(
    rpc: &Rpc,
    input: &Input,
    t: &Transition,
    b: budget::Budget,
    out: &Path,
) -> Result<()> {
    use sp1_sdk::{Elf, HashableKey, Prover, ProvingKey, SP1Stdin};
    let signer = PrivateKeySigner::from_str(&required("PRIVATE_KEY")?)?;
    // An OS lock serializes cooperating processes sharing a submission wallet.
    let lock = std::fs::OpenOptions::new()
        .create(true)
        .truncate(false)
        .read(true)
        .write(true)
        .open(std::env::temp_dir().join(format!("m3ter-prover-{}.lock", signer.address())))?;
    lock.try_lock_exclusive()
        .context("another prover batch is using this wallet")?;
    if out.join("transaction.json").exists() {
        return recover_transaction(rpc, input, out).await;
    }
    preflight(rpc, input, t).await?;
    let estimated =
        estimate_update_gas(rpc, input.rollup, input.anchor.number, &t.payload, b).await?;
    ensure!(
        estimated <= b.total_limit,
        "live gas estimate now exceeds budget; do not buy a proof"
    );
    funding(rpc, signer.address(), estimated).await?;
    // SP1 6.3.1: first four bytes of SHA-256(groth16_vk.bin).
    // Check the actual gateway route before purchasing a proof.
    let verifier = rpc
        .view(input.rollup, "VERIFIER", json!("latest"))
        .await?
        .to_be_bytes::<32>();
    let gateway = Address::from_slice(&verifier[12..]);
    let mut route_data = keccak256("routes(bytes4)").as_slice()[..4].to_vec();
    route_data.extend([0x43, 0x88, 0xa2, 0x1c]);
    route_data.extend([0u8; 28]);
    let route = rpc
        .call(
            "eth_call",
            json!([{"to":gateway,"data":format!("0x{}",hex::encode(route_data))},"latest"]),
        )
        .await?;
    let route = hex::decode(
        route
            .as_str()
            .context("invalid verifier route response")?
            .trim_start_matches("0x"),
    )?;
    ensure!(
        route.len() == 64
            && route[..32].iter().any(|x| *x != 0)
            && route[32..].iter().all(|x| *x == 0),
        "SP1 verifier route missing or frozen; do not buy a proof"
    );
    let client = network_client().await?;
    let elf = Elf::from(std::fs::read(required("SP1_ELF")?)?);
    let pk = client.setup(elf.clone()).await?;
    let onchain = rpc
        .view(input.rollup, "SP1_PROGRAM_VKEY", json!("latest"))
        .await?;
    ensure!(
        B256::from(onchain.to_be_bytes::<32>()) == B256::from_str(&pk.verifying_key().bytes32())?,
        "deployed program key differs from prover guest"
    );
    let mut stdin = SP1Stdin::new();
    stdin.write_slice(&transition::witness(input).map_err(|e| anyhow!(e))?);
    let proof = network_proof(
        &client,
        &pk,
        elf,
        stdin,
        t.public_values.as_slice(),
        out,
        true,
        async {
            preflight(rpc, input, t).await?;
            funding(rpc, signer.address(), estimated).await?;
            Ok(())
        },
    )
    .await?;
    preflight(rpc, input, t).await?;
    let data = commitStateCall {
        anchor: input.anchor.number,
        updates: t.payload.clone().into(),
        proof: proof.bytes().into(),
    }
    .abi_encode();
    let request = json!({"from":signer.address(),"to":input.rollup,"data":format!("0x{}",hex::encode(&data))});
    rpc.call("eth_call", json!([request, "pending"])).await?;
    let actual: u64 =
        quantity(&rpc.call("eth_estimateGas", json!([request])).await?)?.try_into()?;
    let gas = budget::padded(actual).ok_or_else(|| anyhow!("gas overflow"))?;
    ensure!(
        gas <= b.total_limit,
        "final gas with 20% headroom exceeds budget; keep proof, do not send"
    );
    let (max_fee, priority) = funding(rpc, signer.address(), gas).await?;
    let nonce: u64 = quantity(
        &rpc.call(
            "eth_getTransactionCount",
            json!([signer.address(), "pending"]),
        )
        .await?,
    )?
    .try_into()?;
    let wallet = EthereumWallet::from(signer);
    let tx = commit_transaction(
        input.rollup,
        data,
        input.chain_id.try_into()?,
        nonce,
        gas,
        max_fee,
        priority,
    );
    let signed = tx.build(&wallet).await?;
    let raw = signed.encoded_2718();
    // Save signed bytes BEFORE broadcasting. Recovery rebroadcasts the identical
    // transaction/hash, never a newly signed transaction with a second nonce.
    durable_json(
        &out.join("transaction.json"),
        &json!({"hash":signed.tx_hash(),"raw":format!("0x{}",hex::encode(&raw))}),
    )?;
    let provider = ProviderBuilder::new().connect_http(rpc.url.parse()?);
    let pending = provider.send_raw_transaction(&raw).await?;
    let receipt = pending
        .with_required_confirmations(env_u64("CONFIRMATIONS", 2)?)
        .get_receipt()
        .await?;
    ensure!(
        receipt.status(),
        "commit reverted; do not mark actions verified"
    );
    std::fs::write(
        out.join("receipt.json"),
        serde_json::to_vec_pretty(&receipt)?,
    )?;
    println!("Committed {}", receipt.transaction_hash);
    if std::env::var_os("ACTIONS_FILE").is_none() {
        // A receipt can contain skipped words. Only the scheduler consumes
        // rows, based on the actual finalized accounts on the next pass.
        let number = receipt
            .block_number
            .ok_or_else(|| anyhow!("receipt missing block number"))?;
        let canonical = rpc
            .call(
                "eth_getBlockByNumber",
                json!([format!("0x{number:x}"), false]),
            )
            .await?;
        ensure!(
            Some(serde_json::from_value::<B256>(canonical["hash"].clone())?) == receipt.block_hash,
            "receipt reorged before database reconciliation"
        );
    }
    std::fs::write(
        out.join("complete.json"),
        serde_json::to_vec(&json!({"transaction":receipt.transaction_hash}))?,
    )?;
    Ok(())
}
fn commit_transaction(
    rollup: Address,
    data: Vec<u8>,
    chain_id: u64,
    nonce: u64,
    gas: u64,
    max_fee: u128,
    priority: u128,
) -> TransactionRequest {
    TransactionRequest::default()
        .to(rollup)
        .input(Bytes::from(data).into())
        .nonce(nonce)
        .with_chain_id(chain_id)
        .gas_limit(gas)
        .max_fee_per_gas(max_fee)
        .max_priority_fee_per_gas(priority)
}
fn has_paid_artifacts(out: &Path) -> bool {
    [
        "paid-attempt.json",
        "request.json",
        "proof.bin",
        "transaction.json",
    ]
    .iter()
    .any(|name| out.join(name).exists())
}
#[cfg(test)]
mod recovery_tests {
    #[tokio::test]
    async fn signed_transaction_roundtrip_preserves_chain_nonce_destination_and_input() {
        use super::*;
        use alloy::{
            consensus::{Transaction, TxEnvelope},
            eips::Decodable2718,
        };
        let signer = PrivateKeySigner::from_str(&"01".repeat(32)).unwrap();
        let wallet = EthereumWallet::from(signer);
        let destination = Address::from([7u8; 20]);
        let request =
            commit_transaction(destination, vec![1, 2, 3, 4], 11155111, 42, 200000, 100, 2);
        let signed = request.build(&wallet).await.unwrap();
        let raw = signed.encoded_2718();
        let decoded = TxEnvelope::decode_2718(&mut raw.as_slice()).unwrap();
        assert_eq!(decoded.chain_id(), Some(11155111));
        assert_eq!(decoded.nonce(), 42);
        assert_eq!(decoded.to(), Some(destination));
        assert_eq!(decoded.input().as_ref(), &[1, 2, 3, 4]);
        assert_eq!(*decoded.tx_hash(), keccak256(&raw));
        assert_eq!(decoded.tx_hash(), signed.tx_hash());
    }

    #[test]
    fn paid_request_blocks_witness_overwrite_before_proof_arrives() {
        let dir = std::env::temp_dir().join(format!(
            "m3ter-recovery-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        std::fs::create_dir(&dir).unwrap();
        assert!(!super::has_paid_artifacts(&dir));
        for name in [
            "paid-attempt.json",
            "request.json",
            "proof.bin",
            "transaction.json",
        ] {
            std::fs::write(dir.join(name), b"{}").unwrap();
            assert!(super::has_paid_artifacts(&dir));
            std::fs::remove_file(dir.join(name)).unwrap();
        }
        std::fs::remove_dir(dir).unwrap();
    }
}
fn durable_json(path: &Path, value: &Value) -> Result<()> {
    let file = std::fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(path)?;
    serde_json::to_writer(&file, value)?;
    file.sync_all()?;
    if let Some(parent) = path.parent() {
        std::fs::File::open(parent)?.sync_all()?;
    }
    Ok(())
}
#[cfg(feature = "proving")]
async fn recover_transaction(rpc: &Rpc, input: &Input, out: &Path) -> Result<()> {
    ensure!(
        quantity(&rpc.call("eth_chainId", json!([])).await?)? == input.chain_id,
        "wrong recovery chain"
    );
    let saved: Value = serde_json::from_slice(&std::fs::read(out.join("transaction.json"))?)?;
    let hash = saved["hash"].as_str().context("missing transaction hash")?;
    if let Some(raw) = saved["raw"].as_str() {
        ensure!(
            format!("{}", keccak256(hex::decode(raw.trim_start_matches("0x"))?)) == hash,
            "saved transaction hash mismatch"
        );
        let _ = rpc.call("eth_sendRawTransaction", json!([raw])).await;
    }
    let receipt = rpc
        .call("eth_getTransactionReceipt", json!([hash]))
        .await
        .context("transaction still pending; retry recovery later")?;
    ensure!(
        quantity(&receipt["status"])? == U256::from(1),
        "transaction reverted; manual review required"
    );
    let number: u64 = quantity(&receipt["blockNumber"])?.try_into()?;
    let head: u64 = quantity(&rpc.call("eth_blockNumber", json!([])).await?)?.try_into()?;
    ensure!(
        head.saturating_sub(number) + 1 >= env_u64("CONFIRMATIONS", 2)?,
        "awaiting confirmations"
    );
    let block = rpc
        .call(
            "eth_getBlockByNumber",
            json!([receipt["blockNumber"], false]),
        )
        .await?;
    ensure!(
        block["hash"] == receipt["blockHash"],
        "receipt is not canonical"
    );
    std::fs::write(
        out.join("receipt.json"),
        serde_json::to_vec_pretty(&receipt)?,
    )?;
    if !out.join("complete.json").exists() {
        durable_json(&out.join("complete.json"), &json!({"transaction":hash}))?;
    }
    println!("Recovered committed transaction {hash}");
    Ok(())
}
#[cfg(feature = "proving")]
fn padded_work(cycles: u64, pgu: Option<u64>) -> Result<(u64, u64)> {
    let pad = |n: u64| {
        n.checked_add(n.div_ceil(10))
            .ok_or_else(|| anyhow!("SP1 work overflow"))
    };
    Ok((
        pad(cycles)?,
        pad(pgu.ok_or_else(|| anyhow!("SP1 execution did not report PGU"))?)?,
    ))
}

#[cfg(feature = "proving")]
fn within_proving_budget(cycles: u64, pgu: u64) -> Result<bool> {
    Ok(cycles <= env_u64("MAX_PROVER_CYCLES", 2_000_000_000)?
        && pgu <= env_u64("MAX_PROVER_PGU", 2_000_000_000)?)
}

#[cfg(feature = "proving")]
async fn execute_fixture() -> Result<()> {
    use sp1_sdk::{Elf, HashableKey, Prover, ProverClient, ProvingKey, SP1Stdin};
    let client = ProverClient::builder().light().build().await;
    let elf = Elf::from(std::fs::read(required("SP1_ELF")?)?);
    let pk = client.setup(elf.clone()).await?;
    println!("Program verification key: {}", pk.verifying_key().bytes32());
    // Reuse the same SP1 setup for all offline workload samples.
    for path in std::iter::once(required("WITNESS_FILE")?).chain(std::env::args().skip(2)) {
        let input: Input = serde_json::from_slice(&std::fs::read(path)?)?;
        let expected = transition::execute(&input).map_err(|e| anyhow!(e))?;
        println!(
            "Executing {} words, {} signed claims",
            expected.updates.len(),
            input.actions.len()
        );
        let mut stdin = SP1Stdin::new();
        stdin.write_slice(&transition::witness(&input).map_err(|e| anyhow!(e))?);
        let (public, report) = client
            .execute(elf.clone(), stdin)
            .cycle_limit(env_u64("MAX_PROVER_CYCLES", 2_000_000_000)?)
            .calculate_gas(true)
            .await?;
        ensure!(
            public.as_slice() == expected.public_values.as_slice(),
            "SP1 guest public values differ from host"
        );
        println!(
            "SP1 local execution: {} cycles; {:?} PGU",
            report.total_instruction_count(),
            report.gas()
        );
        let (cycles, pgu) = padded_work(report.total_instruction_count(), report.gas())?;
        println!("With 10% margin: {cycles} cycles, {pgu} PGU");
        ensure!(
            within_proving_budget(cycles, pgu)?,
            "batch exceeds configured proving budget"
        );
    }
    Ok(())
}
#[cfg(feature = "proving")]
async fn network_status() -> Result<()> {
    use sp1_sdk::{
        network::{signer::NetworkSigner, NetworkMode},
        ProverClient, SP1ProofMode,
    };
    let client = ProverClient::builder()
        .network_for(NetworkMode::Mainnet)
        .signer(NetworkSigner::local(&required("SP1_PRIVATE_KEY")?)?)
        .build()
        .await;
    println!("SP1 balance (PROVE wei): {}", client.get_balance().await?);
    match client
        .get_proof_request_params(SP1ProofMode::Groth16)
        .await?
    {
        sp1_sdk::network::proto::GetProofRequestParamsResponse::Auction(p) => println!(
            "Network quote: {} PROVE wei/PGU; base fee {} PROVE wei; tick {}",
            p.max_price_per_pgu, p.base_fee, p.tick_size
        ),
        _ => bail!("unsupported network pricing mode"),
    }
    Ok(())
}
#[tokio::main]
async fn main() -> Result<()> {
    let mode = std::env::args().nth(1).unwrap_or_else(|| "plan".into());
    #[cfg(feature = "proving")]
    if mode == "genesis-proof" {
        return fork::proof().await;
    }
    if mode == "fork" {
        return fork::command();
    }
    #[cfg(feature = "proving")]
    if mode == "network-status" {
        return network_status().await;
    }

    #[cfg(feature = "proving")]
    if mode == "execute-fixture" {
        return execute_fixture().await;
    }
    ensure!(
        mode == "plan" || mode == "run" || mode == "recover",
        "usage: m3tering-prover [plan|run|recover|execute-fixture]"
    );
    let rpc = Rpc {
        url: required("RPC_URL")?,
        client: reqwest::Client::builder()
            .timeout(std::time::Duration::from_secs(60))
            .build()?,
    };
    let (_target_guard, rollup) = fork::active_target().await?;
    let out = std::path::PathBuf::from(
        std::env::var("OUTPUT_DIR").unwrap_or_else(|_| "prover-output".into()),
    );
    std::fs::create_dir_all(&out)?;
    let output_lock = std::fs::OpenOptions::new()
        .create(true)
        .truncate(false)
        .read(true)
        .write(true)
        .open(out.join(".lock"))?;
    output_lock
        .try_lock_exclusive()
        .context("another process is using OUTPUT_DIR")?;

    if mode == "recover" {
        #[cfg(feature = "proving")]
        {
            ensure!(
                out.join("paid-attempt.json").exists(),
                "no paid attempt to recover"
            );
            let input: Input = serde_json::from_slice(&std::fs::read(out.join("input.json"))?)?;
            ensure!(input.rollup == rollup, "recovery Rollup mismatch");
            let t = transition::execute(&input).map_err(|e| anyhow!(e))?;
            let head = rpc
                .call("eth_getBlockByNumber", json!(["latest", false]))
                .await?;
            return prove_and_send(
                &rpc,
                &input,
                &t,
                budget(quantity(&head["gasLimit"])?.try_into()?)?,
                &out,
            )
            .await;
        }
        #[cfg(not(feature = "proving"))]
        bail!("recovery requires --features proving");
    }

    ensure!(!has_paid_artifacts(&out), "OUTPUT_DIR contains a paid attempt: use recover or a new directory; do not overwrite its witness");
    let (input, t, b) = plan(&rpc, rollup).await?;
    std::fs::write(out.join("input.json"), serde_json::to_vec_pretty(&input)?)?;
    std::fs::write(out.join("transition.json"), serde_json::to_vec_pretty(&t)?)?;
    std::fs::File::open(out.join("input.json"))?.sync_all()?;
    std::fs::File::open(out.join("transition.json"))?.sync_all()?;
    std::fs::File::open(&out)?.sync_all()?;

    if mode == "run" {
        #[cfg(feature = "proving")]
        prove_and_send(&rpc, &input, &t, b, &out).await?;
        #[cfg(not(feature = "proving"))]
        {
            let _ = b;
            bail!("rebuild with --features proving to submit paid requests");
        }
    }
    Ok(())
}
