use ed25519_dalek::{Signature, Verifier, VerifyingKey};

pub fn verify_ed25519_signature(digest_hex: &str, signature_hex: &str, public_key_hex: &str) -> bool {
    let Ok(pk_bytes) = hex::decode(public_key_hex.trim()) else { return false };
    let Ok(pk_arr): Result<[u8; 32], _> = pk_bytes.try_into() else { return false };
    let Ok(verifying_key) = VerifyingKey::from_bytes(&pk_arr) else { return false };

    let Ok(sig_bytes) = hex::decode(signature_hex.trim()) else { return false };
    let Ok(sig_arr): Result<[u8; 64], _> = sig_bytes.try_into() else { return false };
    let signature = Signature::from_bytes(&sig_arr);

    let msg = digest_hex.trim().to_ascii_lowercase();
    verifying_key.verify(msg.as_bytes(), &signature).is_ok()
}
