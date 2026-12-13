//! Private RLP witness. Storage keys are physical EVM slot numbers before trie hashing.
use alloy_primitives::{keccak256, Address, Bytes, B256, U256};
use alloy_rlp::{Decodable, Rlp, RlpDecodable};
use alloy_trie::{
    proof::verify_proof, root::storage_root_unhashed, Nibbles, TrieAccount, KECCAK_EMPTY,
};

#[cfg_attr(test, derive(alloy_rlp::RlpEncodable))]
#[derive(RlpDecodable)]
struct Slot {
    key: B256,
    value: U256,
}

#[cfg_attr(test, derive(alloy_rlp::RlpEncodable))]
#[derive(RlpDecodable)]
struct Witness {
    header: Bytes,
    parent: Address,
    account: TrieAccount,
    account_proof: Vec<Bytes>,
    storage: Vec<Slot>,
}

pub fn public_values(input: &[u8]) -> [u8; 128] {
    let w = Witness::decode(&mut &input[..]).expect("invalid snapshot witness");
    // Only the stable header prefix is needed. Hash the entire original header,
    // including optional fork-specific fields, for the canonical block check.
    let mut header = Rlp::new(&w.header).unwrap();
    header.get_next::<B256>().unwrap().unwrap(); // parent hash
    header.get_next::<B256>().unwrap().unwrap(); // ommers hash
    header.get_next::<Address>().unwrap().unwrap(); // beneficiary
    let state_root = header.get_next::<B256>().unwrap().unwrap();
    assert_ne!(w.account.code_hash, KECCAK_EMPTY, "parent has no code");
    verify_proof(
        state_root,
        Nibbles::unpack(keccak256(w.parent)),
        Some(alloy_rlp::encode(w.account)),
        &w.account_proof,
    )
    .expect("invalid parent account proof");

    assert!(w.storage.windows(2).all(|s| s[0].key < s[1].key));
    assert!(w.storage.iter().all(|s| !s.value.is_zero()));
    let root = storage_root_unhashed(w.storage.iter().map(|s| (s.key, s.value)));
    assert_eq!(root, w.account.storage_root, "incomplete parent storage");

    // Solidity layout: words.length at slot 0, words[i] at keccak256(0) + i.
    let length = w
        .storage
        .first()
        .filter(|s| s.key == B256::ZERO)
        .map_or(U256::ZERO, |s| s.value);
    assert!(length <= U256::from(1u64 << 32), "unsupported array length");
    let base = U256::from_be_bytes(keccak256(B256::ZERO).0);
    let mut records = Vec::new();
    for s in w.storage {
        let slot = U256::from_be_bytes(s.key.0);
        if slot >= base && slot < base + length {
            records.extend_from_slice(&(slot - base).to::<u32>().to_be_bytes());
            records.extend_from_slice(&s.value.to_be_bytes::<32>());
        }
    }
    // abi.encode(address parent, bytes32 blockHash, uint256 length, bytes32 recordsHash)
    let mut out = [0; 128];
    out[12..32].copy_from_slice(w.parent.as_slice());
    out[32..64].copy_from_slice(keccak256(w.header).as_slice());
    out[64..96].copy_from_slice(&length.to_be_bytes::<32>());
    out[96..].copy_from_slice(keccak256(records).as_slice());
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    const WITNESS: &[u8] = include_bytes!("../tests/fixtures/sepolia-12327720.rlp");

    #[test]
    fn real_snapshot_matches_solidity_abi() {
        let out = public_values(WITNESS);
        assert_eq!(alloy_primitives::hex::encode_prefixed(out), "0x0000000000000000000000009a9ed9b9a9bec10d1b5e41b1873e78d19501d5fa825a88e4fe54421bf13d13be08b94c1497b99974f4a6929f172e3cddbb191e1400000000000000000000000000000000000000000000000000000000000000091939dae12a4092e8cf53bca0435e923892e52e1636ee899051d388fcd696eb95");
    }

    fn reject_change(edit: impl FnOnce(&mut Witness)) {
        let mut witness = Witness::decode(&mut &WITNESS[..]).unwrap();
        edit(&mut witness);
        let invalid = alloy_rlp::encode(witness);
        assert!(std::panic::catch_unwind(|| public_values(&invalid)).is_err());
    }

    #[test]
    fn authenticate_full_parent_storage_including_unexported_slots() {
        reject_change(|w| {
            w.storage.remove(0);
        }); // array length
        reject_change(|w| {
            w.storage.remove(1);
        }); // program key, outside the export
        reject_change(|w| {
            let base = U256::from_be_bytes(keccak256(B256::ZERO).0);
            let word = w
                .storage
                .iter_mut()
                .find(|s| U256::from_be_bytes(s.key.0) == base + U256::from(1))
                .unwrap();
            word.value += U256::from(1);
        });
    }

    #[test]
    fn authenticate_account_and_storage_preimages() {
        reject_change(|w| w.parent = Address::ZERO);
        reject_change(|w| w.account.storage_root = B256::ZERO);
        reject_change(|w| w.storage.swap(0, 1));
        reject_change(|w| {
            let base = U256::from_be_bytes(keccak256(B256::ZERO).0);
            let before = w.storage.len();
            w.storage
                .retain(|s| U256::from_be_bytes(s.key.0) != base + U256::from(8));
            assert_eq!(w.storage.len() + 1, before);
        });
    }
}
