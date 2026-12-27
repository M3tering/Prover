//! Synthetic, fully authenticated tries for offline tests only.
use alloy_primitives::{keccak256, Bytes, B256, U256};
use alloy_trie::{proof::ProofRetainer, HashBuilder, Nibbles, TrieAccount};
use m3tering_protocol::{
    anchor::{key_slot, Anchor},
    transition::Input,
};
pub fn attach(i: &mut Input) {
    let mut leaves: Vec<_> = i
        .actions
        .keys()
        .map(|&id| (Nibbles::unpack(keccak256(key_slot(id))), id))
        .collect();
    leaves.sort();
    let mut trie = HashBuilder::default()
        .with_proof_retainer(ProofRetainer::from_iter(leaves.iter().map(|p| p.0)));
    for &(path, id) in &leaves {
        let key = i.keys[&(id / 4)][(id % 4) as usize];
        trie.add_leaf(path, &alloy_rlp::encode(U256::from_be_bytes(key.0)));
    }
    let account = alloy_rlp::encode(TrieAccount {
        storage_root: trie.root(),
        nonce: 1,
        code_hash: B256::repeat_byte(3),
        ..Default::default()
    });
    let nodes = trie.take_proof_nodes();
    let path = Nibbles::unpack(keccak256(i.rollup));
    let mut state = HashBuilder::default().with_proof_retainer(ProofRetainer::from_iter([path]));
    state.add_leaf(path, &account);
    let mut fields = vec![Bytes::new(); 9];
    fields[3] = Bytes::copy_from_slice(state.root().as_slice());
    fields[8] = Bytes::from_static(&[42]);
    i.anchor = Anchor {
        number: 42,
        header: alloy_rlp::encode(fields).into(),
        account: account.into(),
        account_proof: state
            .take_proof_nodes()
            .matching_nodes_sorted(&path)
            .into_iter()
            .map(|(_, n)| n)
            .collect(),
        storage: leaves
            .into_iter()
            .map(|(p, id)| {
                (
                    id,
                    nodes
                        .matching_nodes_sorted(&p)
                        .into_iter()
                        .map(|(_, n)| n)
                        .collect(),
                )
            })
            .collect(),
    };
}
