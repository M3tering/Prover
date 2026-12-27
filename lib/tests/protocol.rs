mod support;
use alloy_primitives::{Address, B256, U256};
use ed25519_dalek::{Signer, SigningKey};
use m3tering_protocol::{transition::*, SignedAction};
use std::collections::BTreeMap;
fn action(k: &SigningKey, mwh: u64) -> SignedAction {
    let b = [&[0u8][..], &mwh.to_be_bytes()].concat();
    SignedAction {
        message: hex::encode(&b),
        signature: hex::encode(k.sign(&b).to_bytes()),
    }
}
fn fixture() -> Input {
    let k = SigningKey::from_bytes(&[42; 32]);
    let pk = B256::from(k.verifying_key().to_bytes());
    let mut i = Input {
        anchor: Default::default(),
        chain_id: U256::from(1),
        rollup: Address::repeat_byte(0x11),
        keys: BTreeMap::from([(0, [pk; 4]), (1, [pk; 4]), (1000, [pk; 4])]),
        actions: BTreeMap::from([
            (0, vec![action(&k, 25_600), action(&k, 5_600)]),
            (3, vec![action(&k, 99_999)]),
            (4, vec![action(&k, 1600)]),
            (4000, vec![action(&k, 7000)]),
        ]),
    };
    support::attach(&mut i);
    i
}
#[test]
fn end_to_end_and_export() {
    let i = fixture();
    let t = execute(&i).unwrap();
    assert_eq!(t.updates.len(), 3);
    assert_eq!(unpack(t.updates[0].claims, 0), 100);
    assert_eq!(unpack(t.updates[0].claims, 3), 390);
    assert_eq!(unpack(t.updates[1].claims, 0), 6);
    assert_eq!(t.public_values.as_slice().len(), 32);
    if let Ok(dir) = std::env::var("FIXTURE_DIR") {
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(
            format!("{dir}/input.json"),
            serde_json::to_vec_pretty(&i).unwrap(),
        )
        .unwrap();
        std::fs::write(
            format!("{dir}/transition.json"),
            serde_json::to_vec_pretty(&t).unwrap(),
        )
        .unwrap();
        std::fs::write(format!("{dir}/encoding.json"),serde_json::to_vec_pretty(&serde_json::json!({"commitment":t.public_values,"payload":format!("0x{}",hex::encode(&t.payload)),"anchor":i.anchor.number,"blockHash":alloy_primitives::keccak256(&i.anchor.header)})).unwrap()).unwrap();
    }
}
#[test]
fn untrusted_guest_input_is_checked_independently() {
    let i = fixture();
    let raw = witness(&i).unwrap();
    let t = execute(&i).unwrap();
    assert_eq!(digest(&raw).unwrap(), t.public_values);
    for offset in [32, 59, raw.len() - 1, raw.len() - 113, raw.len() - 73] {
        let mut changed = raw.clone();
        changed[offset] ^= 1;
        assert!(digest(&changed).is_err());
    }
    let mut repeated = raw.clone();
    repeated.extend_from_slice(&raw[raw.len() - 113..]);
    assert!(digest(&repeated).is_err());
    for end in [0, 51, 52, raw.len() - 1] {
        assert!(digest(&raw[..end]).is_err());
    }
    let mut bad = i.clone();
    bad.anchor.storage.insert(0, i.anchor.storage[&3].clone());
    assert!(execute(&bad).is_err());
    bad = i.clone();
    bad.anchor.account_proof.clear();
    assert!(execute(&bad).is_err());
    bad = i.clone();
    bad.anchor.storage.remove(&0);
    assert!(execute(&bad).is_err());
    bad = i.clone();
    bad.chain_id += U256::from(1);
    assert_ne!(execute(&bad).unwrap().public_values, t.public_values);
}
#[test]
fn grouping_and_sub_unit_precision() {
    let mut i = fixture();
    i.actions.retain(|m, _| *m == 0 || *m == 3);
    assert_eq!(execute(&i).unwrap().updates.len(), 1);
    i = fixture();
    i.actions.retain(|m, _| *m == 4);
    let t = execute(&i).unwrap();
    assert_eq!(unpack(t.updates[0].claims, 0), 6);
}

#[test]
fn rejects_id_beyond_slot_capacity() {
    let mut i = fixture();
    let actions = i.actions.remove(&0).unwrap();
    i.actions.insert((MAX_SLOT + 1) * 4, actions);
    assert!(execute(&i).unwrap_err().contains("uint32"));
}

#[test]
fn statement_matches_independent_encoding() {
    let i = fixture();
    let t = execute(&i).unwrap();
    let mut bytes = i.chain_id.to_be_bytes::<32>().to_vec();
    bytes.extend(i.rollup.as_slice());
    bytes.extend(alloy_primitives::keccak256(&i.anchor.header).0);
    for u in &t.updates {
        bytes.extend((u.slot as u32).to_be_bytes());
        bytes.extend(&u.claims.to_be_bytes::<32>()[4..]);
    }
    assert_eq!(t.public_values, alloy_primitives::keccak256(bytes));
}
#[test]
fn four_byte_slot_boundary_is_preserved() {
    for slot in [0x01020304_u64, MAX_SLOT] {
        let mut i = fixture();
        let k = i.keys[&0];
        i.keys.insert(slot, k);
        let mut actions = BTreeMap::new();
        for lane in 0..4 {
            actions.insert(
                slot * 4 + lane,
                vec![action(&SigningKey::from_bytes(&[42; 32]), u64::MAX - lane)],
            );
        }
        i.actions = actions;
        support::attach(&mut i);
        let t = execute(&i).unwrap();
        assert_eq!(t.payload.len(), 32);
        assert_eq!(&t.payload[..4], &(slot as u32).to_be_bytes());
        for lane in 0..4 {
            assert_eq!(unpack(t.updates[0].claims, lane), (u64::MAX - lane) >> 8);
        }
    }
}
#[test]
fn duplicates_reordering_and_skips_converge() {
    let key = SigningKey::from_bytes(&[42; 32]);
    let mut input = fixture();
    let actions = input.actions.get_mut(&0).unwrap();
    actions.extend([
        action(&key, u64::MAX),
        action(&key, 1),
        action(&key, u64::MAX),
    ]);
    let t = execute(&input).unwrap();
    assert_eq!(unpack(t.updates[0].claims, 0), u64::MAX >> 8);
    input.actions.get_mut(&0).unwrap().reverse();
    assert_eq!(execute(&input).unwrap().public_values, t.public_values);
    input.actions.insert(0, vec![action(&key, 0)]);
    assert!(execute(&input).is_err());
}
#[test]
fn signed_domain_and_key_are_required() {
    let k = SigningKey::from_bytes(&[42; 32]);
    for msg in [vec![0u8; 8], vec![1u8; 9], vec![0u8; 10]] {
        let mut input = fixture();
        input.actions.get_mut(&0).unwrap()[0] = SignedAction {
            message: hex::encode(&msg),
            signature: hex::encode(k.sign(&msg).to_bytes()),
        };
        assert!(execute(&input).is_err());
    }
    let mut input = fixture();
    input.actions.get_mut(&0).unwrap()[0].message = "000000000000000001".into();
    assert!(execute(&input).is_err());
    input.keys.get_mut(&0).unwrap()[0] = B256::ZERO;
    assert!(execute(&input).is_err());
}

#[test]
fn floor_only_after_selecting_the_signed_maximum() {
    let mut i = fixture();
    let key = SigningKey::from_bytes(&[42; 32]);
    i.actions = BTreeMap::from([(0, vec![action(&key, 255)])]);
    assert!(execute(&i).is_err());
    i.actions.get_mut(&0).unwrap().push(action(&key, 256));
    assert_eq!(unpack(execute(&i).unwrap().updates[0].claims, 0), 1);
}

#[test]
fn shared_nodes_do_not_authorize_another_path() {
    use alloy_primitives::keccak256;
    use alloy_trie::{proof::verify_proof, Nibbles};
    use m3tering_protocol::anchor::key_slot;
    let mut i = fixture();
    i.actions = (0..256).map(|id| (id, vec![])).collect();
    i.keys = (0..64)
        .map(|slot| (slot, [B256::repeat_byte(slot as u8 + 1); 4]))
        .collect();
    support::attach(&mut i);
    let mut proof = i.anchor.proof(i.actions.keys().copied()).unwrap();
    let root = proof.root(i.rollup, i.anchor.number).unwrap();
    let mut cache = proof.storage(root);
    for id in 0..256 {
        let key = i.keys[&(id / 4)][0].0;
        verify_proof(
            root,
            Nibbles::unpack(keccak256(key_slot(id))),
            Some(alloy_rlp::encode(U256::from_be_bytes(key))),
            &i.anchor.storage[&id],
        )
        .unwrap();
        cache.verify(id as usize, id, &key).unwrap();
        assert!(cache.verify(id as usize, id, &[0; 32]).is_err());
        assert!(cache.verify(id as usize, id ^ 1, &key).is_err());
    }
    let key = i.keys[&0][0].0;
    let path = proof.paths[0].clone();
    let sibling = *proof.paths[1].last().unwrap();
    for invalid in [
        vec![u32::MAX],
        path[..path.len() - 1].to_vec(),
        [path.clone(), vec![sibling]].concat(),
        [path[..path.len() - 1].to_vec(), vec![sibling]].concat(),
    ] {
        proof.paths[0] = invalid;
        let mut cache = proof.storage(root);
        cache.verify(1, 1, &key).unwrap();
        assert!(cache.verify(0, 0, &key).is_err());
    }
    proof.paths[0] = path;
    assert!(proof.storage(B256::ZERO).verify(0, 0, &key).is_err());
}

#[test]
fn signed_mwh_settles_only_complete_units() {
    let k = SigningKey::from_bytes(&[42; 32]);
    let mut i = fixture();
    i.actions.retain(|&id, _| id == 0);
    for mwh in [1, 255, 256, 257, 511, 512, 999, 1000, 1023, 1024, u64::MAX] {
        i.actions.insert(0, vec![action(&k, mwh)]);
        let result = execute(&i);
        if mwh < 256 {
            assert!(result.is_err());
            continue;
        }
        let t = result.unwrap();
        assert_eq!(&t.payload[25..], &mwh.to_be_bytes()[..7]);
        assert_eq!(unpack(t.updates[0].claims, 0) * 256, mwh & !255);
    }
}
