//! Format zero signs the prefix and the lifetime account in big-endian mWh.
use ed25519_dalek::{Signature, VerifyingKey};

pub const FORMAT: u8 = 0;

pub fn message(value: &str) -> Result<[u8; 9], String> {
    let mut bytes = [0; 9];
    hex::decode_to_slice(value.strip_prefix("0x").unwrap_or(value), &mut bytes)
        .map_err(|_| "invalid message hex")?;
    if bytes[0] != FORMAT {
        return Err("unsupported account format".into());
    }
    Ok(bytes)
}

pub fn total(value: &str) -> Result<u64, String> {
    Ok(u64::from_be_bytes(message(value)?[1..].try_into().unwrap()))
}

pub fn verify(key: &[u8; 32], message: &[u8], signature: &[u8]) -> Result<u64, &'static str> {
    if message.len() != 9 || message[0] != FORMAT {
        return Err("expected format zero and a uint64 account");
    }
    let value = u64::from_be_bytes(message[1..].try_into().unwrap());
    if value == 0 || *key == [0; 32] {
        return Err("empty claim or unregistered meter");
    }
    VerifyingKey::from_bytes(key)
        .map_err(|_| "invalid public key")?
        .verify_strict(
            message,
            &Signature::from_slice(signature).map_err(|_| "signature length")?,
        )
        .map_err(|_| "invalid signature")?;
    Ok(value)
}
