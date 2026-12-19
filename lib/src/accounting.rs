//! Format 0 authenticates an absolute register. All nine bytes are signed.
use crate::SignedAction;
use ed25519_dalek::{Signature, VerifyingKey};

pub const FORMAT: u8 = 0;

pub fn total(message: &str) -> Result<u64, String> {
    let bytes = hex::decode(message.strip_prefix("0x").unwrap_or(message))
        .map_err(|_| "invalid message hex")?;
    if bytes.len() != 9 || bytes[0] != FORMAT {
        return Err("expected format 0 and a uint64 mWh register".into());
    }
    Ok(u64::from_be_bytes(bytes[1..].try_into().unwrap()))
}

/// An invalid witness fails the proof. Ingestion filters bad readings before
/// scheduling, then selects the greatest valid register for each meter.
pub fn apply(account: u64, public_key: [u8; 32], actions: &[SignedAction]) -> Result<u64, String> {
    let key = VerifyingKey::from_bytes(&public_key).map_err(|_| "invalid public key")?;
    let mut highest = account;
    for action in actions {
        let value = total(&action.message)?;
        let signature = hex::decode(
            action
                .signature
                .strip_prefix("0x")
                .unwrap_or(&action.signature),
        )
        .map_err(|_| "invalid signature hex")?;
        let signature =
            Signature::from_slice(&signature).map_err(|_| "invalid signature length")?;
        let mut message = [FORMAT; 9];
        message[1..].copy_from_slice(&value.to_be_bytes());
        key.verify_strict(&message, &signature)
            .map_err(|_| "invalid signature")?;
        highest = highest.max(value);
    }
    Ok(highest)
}
