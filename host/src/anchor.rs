//! Assemble EIP-1186 witnesses at a single finalized height. The protocol library
//! verifies the resulting paths before any SP1 request and again inside SP1.
use super::*;
use alloy_trie::TrieAccount;
use m3tering_protocol::anchor::{key_slot, Anchor};

fn header(b: &Value) -> Result<Bytes> {
    let mut fields = Vec::<Bytes>::new();
    for name in [
        "parentHash",
        "sha3Uncles",
        "miner",
        "stateRoot",
        "transactionsRoot",
        "receiptsRoot",
        "logsBloom",
        "difficulty",
        "number",
        "gasLimit",
        "gasUsed",
        "timestamp",
        "extraData",
        "mixHash",
        "nonce",
        "baseFeePerGas",
        "withdrawalsRoot",
        "blobGasUsed",
        "excessBlobGas",
        "parentBeaconBlockRoot",
        "requestsHash",
        "blockAccessListHash",
        "slotNumber",
    ] {
        if b[name].is_null() {
            continue;
        }
        fields.push(match name {
            "difficulty" | "number" | "gasLimit" | "gasUsed" | "timestamp" | "baseFeePerGas"
            | "blobGasUsed" | "excessBlobGas" | "slotNumber" => {
                Bytes::copy_from_slice(quantity(&b[name])?.to_be_bytes_trimmed_vec().as_slice())
            }
            _ => serde_json::from_value(b[name].clone())?,
        });
    }
    let raw = alloy_rlp::encode(fields);
    ensure!(
        keccak256(&raw) == serde_json::from_value::<B256>(b["hash"].clone())?,
        "unsupported or inconsistent Ethereum header"
    );
    Ok(raw.into())
}

fn add_paths(
    anchor: &mut Anchor,
    rollup: Address,
    ids: &[u64],
    keys: &mut BTreeMap<u64, [B256; 4]>,
    proof: &Value,
) -> Result<()> {
    ensure!(
        serde_json::from_value::<Address>(proof["address"].clone())? == rollup,
        "wrong proof address"
    );
    let account = alloy_rlp::encode(TrieAccount {
        nonce: quantity(&proof["nonce"])?.try_into()?,
        balance: quantity(&proof["balance"])?,
        storage_root: serde_json::from_value(proof["storageHash"].clone())?,
        code_hash: serde_json::from_value(proof["codeHash"].clone())?,
    });
    if anchor.account.is_empty() {
        anchor.account = account.into();
        anchor.account_proof = serde_json::from_value(proof["accountProof"].clone())?;
    } else {
        ensure!(
            anchor.account.as_ref() == account.as_slice(),
            "inconsistent account proofs"
        );
    }
    let mut requested: BTreeMap<_, _> = ids.iter().map(|&id| (key_slot(id), id)).collect();
    for entry in proof["storageProof"]
        .as_array()
        .context("missing storage proofs")?
    {
        let slot = B256::from(quantity(&entry["key"])?.to_be_bytes::<32>());
        let id = requested
            .remove(&slot)
            .context("unexpected or repeated key slot")?;
        keys.get_mut(&(id / 4)).context("missing key group")?[(id % 4) as usize] =
            B256::from(quantity(&entry["value"])?.to_be_bytes::<32>());
        anchor
            .storage
            .insert(id, serde_json::from_value(entry["proof"].clone())?);
    }
    ensure!(requested.is_empty(), "incomplete signing-key proofs");
    Ok(())
}

pub async fn capture(
    rpc: &Rpc,
    head: &Value,
    rollup: Address,
    ids: Vec<u64>,
    keys: &mut BTreeMap<u64, [B256; 4]>,
) -> Result<Anchor> {
    let mut anchor = Anchor {
        number: quantity(&head["number"])?.try_into()?,
        header: header(head)?,
        ..Default::default()
    };
    for batch in ids.chunks(64) {
        let slots: Vec<_> = batch.iter().copied().map(key_slot).collect();
        let proof = rpc
            .call("eth_getProof", json!([rollup, slots, head["number"]]))
            .await?;
        add_paths(&mut anchor, rollup, batch, keys, &proof)?;
    }
    Ok(anchor)
}

#[test]
fn sepolia_header_and_live_storage_path() -> Result<()> {
    let sample: Value = serde_json::from_str(include_str!("../../fixtures/sepolia-key.json"))?;
    let b = &sample["b"];
    let p = &sample["p"];
    let addr: Address = serde_json::from_value(p["address"].clone())?;
    let mut anchor = Anchor {
        number: quantity(&b["number"])?.try_into()?,
        header: header(b)?,
        ..Default::default()
    };
    let mut keys = BTreeMap::from([(1, [B256::ZERO; 4])]);
    add_paths(&mut anchor, addr, &[7], &mut keys, p)?;
    let proof = anchor.proof([7].into_iter()).unwrap();
    let root = proof.root(addr, anchor.number).unwrap();
    proof.storage(root).verify(0, 7, &keys[&1][3].0).unwrap();
    assert!(proof.storage(root).verify(0, 6, &keys[&1][3].0).is_err());
    assert!(add_paths(&mut anchor, addr, &[6], &mut keys, p).is_err());
    let mut altered = b.clone();
    altered["slotNumber"] = json!("0x1");
    assert!(header(&altered).is_err());
    Ok(())
}
