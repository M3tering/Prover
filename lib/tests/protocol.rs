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
    Input {
        chain_id: U256::from(1),
        rollup: Address::repeat_byte(0x11),
        keys: BTreeMap::from([(0, [pk; 4]), (1, [pk; 4]), (1000, [pk; 4])]),
        actions: BTreeMap::from([
            (0, vec![action(&k, 25_600), action(&k, 5_600)]),
            (3, vec![action(&k, 99_999)]),
            (4, vec![action(&k, 600)]),
            (4000, vec![action(&k, 7000)]),
        ]),
    }
}
#[test]
fn end_to_end_and_export() {
    let i = fixture();
    let t = execute(&i).unwrap();
    assert_eq!(t.updates.len(), 3);
    assert_eq!(unpack(t.updates[0].claims, 0), 25_600);
    assert_eq!(unpack(t.updates[0].claims, 3), 99_999);
    assert_eq!(unpack(t.updates[1].claims, 0), 600);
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
        std::fs::write(format!("{dir}/encoding.json"),serde_json::to_vec_pretty(&serde_json::json!({"commitment":t.public_values,"payload":format!("0x{}",hex::encode(&t.payload)),"keyHash":t.updates[0].keys_hash})).unwrap()).unwrap();
    }
}
#[test]
fn untrusted_guest_input_is_checked_independently() {
    let i = fixture();
    let raw = witness(&i).unwrap();
    let t = execute(&i).unwrap();
    assert_eq!(digest(&raw).unwrap(), t.public_values);
    assert_eq!(raw.len(), 52 + 4 * 113);
    for offset in [0, 32, 52 + 7] {
        let mut changed = raw.clone();
        changed[offset] ^= 1;
        assert_ne!(digest(&changed).unwrap(), t.public_values);
    }
    for offset in [52, 60, 92, 100, 101] {
        let mut changed = raw.clone();
        changed[offset] ^= 1;
        assert!(digest(&changed).is_err());
    }
    let mut repeated = raw.clone();
    repeated.extend_from_slice(&raw[52..165]);
    assert!(digest(&repeated).is_err());
    repeated.truncate(raw.len());
    repeated[165..278].copy_from_slice(&raw[52..165]);
    assert!(digest(&repeated).is_err());
    for end in [0, 51, 52, raw.len() - 1] {
        assert!(digest(&raw[..end]).is_err());
    }
}
#[test]
fn grouping_and_sub_wh_precision() {
    let mut i = fixture();
    i.actions.retain(|m, _| *m == 0 || *m == 3);
    assert_eq!(execute(&i).unwrap().updates.len(), 1);
    i = fixture();
    i.actions.retain(|m, _| *m == 4);
    let t = execute(&i).unwrap();
    assert_eq!(unpack(t.updates[0].claims, 0), 600);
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
    for u in &t.updates {
        let mut keys = [0u8; 128];
        for lane in 0..4 {
            if i.actions.contains_key(&(4 * u.slot + lane)) {
                let start = lane as usize * 32;
                keys[start..start + 32].copy_from_slice(i.keys[&u.slot][lane as usize].as_slice());
            }
        }
        bytes.extend((u.slot as u32).to_be_bytes());
        bytes.extend(u.claims.to_be_bytes::<32>());
        bytes.extend(alloy_primitives::keccak256(keys).0);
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
        let t = execute(&i).unwrap();
        assert_eq!(t.payload.len(), 36);
        assert_eq!(&t.payload[..4], &(slot as u32).to_be_bytes());
        for lane in 0..4 {
            assert_eq!(unpack(t.updates[0].claims, lane), u64::MAX - lane);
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
    assert_eq!(unpack(t.updates[0].claims, 0), u64::MAX);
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
