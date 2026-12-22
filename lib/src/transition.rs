//! State-independent proofs of signed lifetime accounts.
use crate::{accounting, SignedAction};
use alloy_primitives::{keccak256, Address, B256, U256};
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;

pub const MAX_SLOT: u64 = u32::MAX as u64;
const DOMAIN: usize = 32 + 20;
const READING: usize = 8 + 32 + 9 + 64;
const RECORD: usize = 4 + 32 + 32;

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Input {
    pub chain_id: U256,
    pub rollup: Address,
    pub keys: BTreeMap<u64, [B256; 4]>,
    pub actions: BTreeMap<u64, Vec<SignedAction>>,
}
#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct Update {
    pub slot: u64,
    pub claims: U256,
    pub keys_hash: B256,
}
#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct Transition {
    pub public_values: B256,
    pub updates: Vec<Update>,
    pub payload: Vec<u8>,
}
pub fn unpack(word: U256, lane: u64) -> u64 {
    assert!(lane < 4);
    ((word >> (lane as usize * 64)) & U256::from(u64::MAX)).to::<u64>()
}

/// Host-side selection. A scheduled batch already has one maximum per ID.
/// Offline inputs can contain multiple readings. Only the highest goes into SP1.
pub fn witness(input: &Input) -> Result<Vec<u8>, String> {
    let mut raw = Vec::with_capacity(DOMAIN + READING * input.actions.len());
    raw.extend(input.chain_id.to_be_bytes::<32>());
    raw.extend(input.rollup.as_slice());
    for (&id, actions) in &input.actions {
        if id / 4 > MAX_SLOT {
            return Err("id exceeds uint32 slot".into());
        }
        let key = input.keys.get(&(id / 4)).ok_or("missing key group")?[(id % 4) as usize];
        let mut best = None;
        for action in actions {
            let msg = accounting::message(&action.message)?;
            let mut sig = [0; 64];
            hex::decode_to_slice(
                action
                    .signature
                    .strip_prefix("0x")
                    .unwrap_or(&action.signature),
                &mut sig,
            )
            .map_err(|_| "invalid signature hex")?;
            if actions.len() > 1 {
                accounting::verify(&key.0, &msg, &sig)?;
            }
            if best.as_ref().is_none_or(|(m, _)| msg > *m) {
                best = Some((msg, sig));
            }
        }
        let (msg, sig) = best.ok_or("no signed reading")?;
        raw.extend(id.to_be_bytes());
        raw.extend(key.0);
        raw.extend(msg);
        raw.extend(sig);
    }
    Ok(raw)
}

/// The guest accepts untrusted bytes directly. Validate ordering, bounds, keys
/// and signatures here even when the host already checked the same inputs.
pub fn transcript(raw: &[u8]) -> Result<Vec<u8>, &'static str> {
    if raw.len() <= DOMAIN || (raw.len() - DOMAIN) % READING != 0 {
        return Err("invalid witness length");
    }
    let mut bytes = Vec::with_capacity(DOMAIN + (raw.len() - DOMAIN) / READING * RECORD);
    bytes.extend_from_slice(&raw[..DOMAIN]);
    let mut previous = None;
    let mut rows = raw[DOMAIN..].chunks_exact(READING).peekable();
    while let Some(row) = rows.peek() {
        let slot = meter_id(row) / 4;
        if slot > MAX_SLOT {
            return Err("id exceeds uint32 slot");
        }
        let mut keys = [0u8; 128];
        let mut claims = [0u8; 32];
        while let Some(row) = rows.next_if(|row| meter_id(row) / 4 == slot) {
            let id = meter_id(row);
            if previous.is_some_and(|p| id <= p) {
                return Err("unordered or duplicate meter");
            }
            previous = Some(id);
            let lane = (id % 4) as usize;
            let key: &[u8; 32] = row[8..40].try_into().unwrap();
            let total = accounting::verify(key, &row[40..49], &row[49..])?;
            keys[lane * 32..lane * 32 + 32].copy_from_slice(key);
            // The first meter occupies the least significant 64 bits.
            claims[24 - lane * 8..32 - lane * 8].copy_from_slice(&total.to_be_bytes());
        }
        bytes.extend((slot as u32).to_be_bytes());
        bytes.extend(claims);
        bytes.extend(keccak256(keys).0);
    }
    Ok(bytes)
}

fn meter_id(row: &[u8]) -> u64 {
    u64::from_be_bytes(row[..8].try_into().unwrap())
}

pub fn execute(input: &Input) -> Result<Transition, String> {
    let bytes = transcript(&witness(input)?)?;
    let count = (bytes.len() - DOMAIN) / RECORD;
    let mut updates = Vec::with_capacity(count);
    let mut payload = Vec::with_capacity(36 * count);
    for record in bytes[DOMAIN..].chunks_exact(RECORD) {
        payload.extend_from_slice(&record[..36]);
        updates.push(Update {
            slot: u32::from_be_bytes(record[..4].try_into().unwrap()) as u64,
            claims: U256::from_be_slice(&record[4..36]),
            keys_hash: B256::from_slice(&record[36..]),
        });
    }
    Ok(Transition {
        public_values: keccak256(&bytes),
        updates,
        payload,
    })
}

pub fn digest(raw: &[u8]) -> Result<B256, &'static str> {
    Ok(keccak256(transcript(raw)?))
}
