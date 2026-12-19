//! Round 10 (S8): TOTP MFA primitives.
//!
//! Pure crypto/data helpers used by the `/api/mfa/*` and `/api/login/mfa`
//! handlers: RFC 4648 base32, RFC 6238 TOTP (SHA-1, 6 digits, 30 s step,
//! ±1 step window, replay protection via a strictly increasing matched step),
//! AES-256-GCM secret encryption with the user id as AAD, and 80-bit recovery
//! codes stored only as SHA-256 hashes.

use ring::{
    aead::{Aad, LessSafeKey, Nonce, UnboundKey, AES_256_GCM},
    hmac,
    rand::{SecureRandom, SystemRandom},
};
use subtle::ConstantTimeEq;
use uuid::Uuid;

pub const TOTP_STEP_SECONDS: u64 = 30;
pub const TOTP_DIGITS: usize = 6;
pub const TOTP_SECRET_LEN: usize = 20;
pub const TOTP_WINDOW_STEPS: i64 = 1;
pub const RECOVERY_CODE_COUNT: usize = 10;
pub const RECOVERY_CODE_BYTES: usize = 10;
pub const RECOVERY_CODE_CHARS: usize = 16;
pub const AEAD_NONCE_LEN: usize = 12;

const BASE32_ALPHABET: &[u8; 32] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";

/// RFC 4648 base32 encoding, uppercase and without padding.
pub fn base32_encode(data: &[u8]) -> String {
    let mut out = String::with_capacity((data.len() * 8).div_ceil(5));
    let mut buffer: u16 = 0;
    let mut bits: u8 = 0;
    for &byte in data {
        buffer = (buffer << 8) | byte as u16;
        bits += 8;
        while bits >= 5 {
            bits -= 5;
            out.push(BASE32_ALPHABET[((buffer >> bits) & 0x1f) as usize] as char);
            buffer &= if bits == 0 { 0 } else { (1 << bits) - 1 };
        }
    }
    if bits > 0 {
        out.push(BASE32_ALPHABET[((buffer << (5 - bits)) & 0x1f) as usize] as char);
    }
    out
}

/// RFC 4648 base32 decoding. Accepts uppercase or lowercase, tolerates
/// trailing `=` padding, and rejects invalid characters, impossible lengths
/// and non-zero trailing bits.
#[allow(dead_code)]
pub fn base32_decode(input: &str) -> Result<Vec<u8>, String> {
    let trimmed = input.trim().trim_end_matches('=');
    if trimmed.is_empty() {
        return Ok(Vec::new());
    }
    let mut out = Vec::with_capacity(trimmed.len() * 5 / 8);
    let mut buffer: u32 = 0;
    let mut bits: u8 = 0;
    for ch in trimmed.chars() {
        let upper = ch.to_ascii_uppercase();
        let value: u32 = match upper {
            'A'..='Z' => (upper as u8 - b'A') as u32,
            '2'..='7' => (upper as u8 - b'2' + 26) as u32,
            _ => return Err(format!("invalid base32 character: {ch:?}")),
        };
        buffer = (buffer << 5) | value;
        bits += 5;
        if bits >= 8 {
            bits -= 8;
            out.push((buffer >> bits) as u8);
            buffer &= if bits == 0 { 0 } else { (1 << bits) - 1 };
        }
    }
    if bits >= 5 {
        return Err("invalid base32 length".to_string());
    }
    if buffer != 0 {
        return Err("non-zero base32 padding bits".to_string());
    }
    Ok(out)
}

/// Generate a 20-byte TOTP secret from the OS CSPRNG.
pub fn generate_totp_secret() -> Result<[u8; TOTP_SECRET_LEN], String> {
    let rng = SystemRandom::new();
    let mut secret = [0u8; TOTP_SECRET_LEN];
    rng.fill(&mut secret)
        .map_err(|_| "failed to generate TOTP secret".to_string())?;
    Ok(secret)
}

/// HOTP truncation (RFC 4226) over HMAC-SHA1, formatted as 6 decimal digits.
pub fn hotp_code(secret: &[u8], counter: u64) -> String {
    let key = hmac::Key::new(hmac::HMAC_SHA1_FOR_LEGACY_USE_ONLY, secret);
    let tag = hmac::sign(&key, &counter.to_be_bytes());
    let bytes = tag.as_ref();
    let offset = (bytes[bytes.len() - 1] & 0x0f) as usize;
    let binary = (((bytes[offset] as u32) & 0x7f) << 24)
        | ((bytes[offset + 1] as u32) << 16)
        | ((bytes[offset + 2] as u32) << 8)
        | (bytes[offset + 3] as u32);
    format!("{:06}", binary % 1_000_000)
}

pub fn totp_step(unix_seconds: i64) -> i64 {
    unix_seconds.div_euclid(TOTP_STEP_SECONDS as i64)
}

/// RFC 6238 TOTP code for `unix_seconds` (30 s step, SHA-1, 6 digits).
#[allow(dead_code)]
pub fn totp_code_at(secret: &[u8], unix_seconds: i64) -> String {
    let step = totp_step(unix_seconds).max(0) as u64;
    hotp_code(secret, step)
}

/// Verify a 6-digit TOTP code over the ±1 step window and enforce replay
/// protection: a matched step must be strictly greater than `last_used_step`.
/// Returns the matched step on success.
pub fn verify_totp_code(
    secret: &[u8],
    code: &str,
    unix_seconds: i64,
    last_used_step: Option<i64>,
) -> Option<i64> {
    let code = code.trim();
    if !is_six_digit_code(code) {
        return None;
    }
    let current = totp_step(unix_seconds);
    let mut matched = None;
    for delta in -TOTP_WINDOW_STEPS..=TOTP_WINDOW_STEPS {
        let Some(step) = current.checked_add(delta) else {
            continue;
        };
        if step < 0 {
            continue;
        }
        if last_used_step.is_some_and(|last| step <= last) {
            continue;
        }
        let candidate = hotp_code(secret, step as u64);
        if candidate.as_bytes().ct_eq(code.as_bytes()).unwrap_u8() == 1 {
            matched = Some(step);
        }
    }
    matched
}

pub fn is_six_digit_code(code: &str) -> bool {
    code.len() == TOTP_DIGITS && code.bytes().all(|b| b.is_ascii_digit())
}

/// Encrypt a TOTP secret with AES-256-GCM. Returns base64(nonce || ciphertext
/// || tag); the user id is bound as AAD so a ciphertext cannot be moved to
/// another user's row.
pub fn encrypt_secret(
    key: &[u8; 32],
    secret: &[u8],
    user_id: &Uuid,
) -> Result<String, String> {
    use base64::{engine::general_purpose::STANDARD, Engine as _};
    let unbound = UnboundKey::new(&AES_256_GCM, key)
        .map_err(|_| "invalid AES-256-GCM key".to_string())?;
    let sealing_key = LessSafeKey::new(unbound);
    let rng = SystemRandom::new();
    let mut nonce_bytes = [0u8; AEAD_NONCE_LEN];
    rng.fill(&mut nonce_bytes)
        .map_err(|_| "failed to generate AEAD nonce".to_string())?;
    let nonce = Nonce::assume_unique_for_key(nonce_bytes);
    let mut in_out = secret.to_vec();
    sealing_key
        .seal_in_place_append_tag(nonce, Aad::from(user_id.as_bytes()), &mut in_out)
        .map_err(|_| "failed to encrypt MFA secret".to_string())?;
    let mut combined = Vec::with_capacity(AEAD_NONCE_LEN + in_out.len());
    combined.extend_from_slice(&nonce_bytes);
    combined.extend_from_slice(&in_out);
    Ok(STANDARD.encode(combined))
}

/// Decrypt a base64(nonce || ciphertext || tag) TOTP secret. A wrong key, a
/// different user id (AAD) or tampered bytes fail closed with an error.
pub fn decrypt_secret(
    key: &[u8; 32],
    ciphertext_b64: &str,
    user_id: &Uuid,
) -> Result<Vec<u8>, String> {
    use base64::{engine::general_purpose::STANDARD, Engine as _};
    let combined = STANDARD
        .decode(ciphertext_b64)
        .map_err(|_| "invalid MFA ciphertext encoding".to_string())?;
    if combined.len() <= AEAD_NONCE_LEN {
        return Err("MFA ciphertext is too short".to_string());
    }
    let (nonce_bytes, sealed) = combined.split_at(AEAD_NONCE_LEN);
    let nonce_arr: [u8; AEAD_NONCE_LEN] = nonce_bytes
        .try_into()
        .map_err(|_| "invalid AEAD nonce".to_string())?;
    let nonce = Nonce::assume_unique_for_key(nonce_arr);
    let unbound = UnboundKey::new(&AES_256_GCM, key)
        .map_err(|_| "invalid AES-256-GCM key".to_string())?;
    let opening_key = LessSafeKey::new(unbound);
    let mut in_out = sealed.to_vec();
    let plaintext = opening_key
        .open_in_place(nonce, Aad::from(user_id.as_bytes()), &mut in_out)
        .map_err(|_| "failed to decrypt MFA secret".to_string())?;
    Ok(plaintext.to_vec())
}

/// Generate ten 80-bit recovery codes rendered as `XXXX-XXXX-XXXX-XXXX`.
pub fn generate_recovery_codes() -> Result<Vec<String>, String> {
    let rng = SystemRandom::new();
    let mut codes = Vec::with_capacity(RECOVERY_CODE_COUNT);
    for _ in 0..RECOVERY_CODE_COUNT {
        let mut bytes = [0u8; RECOVERY_CODE_BYTES];
        rng.fill(&mut bytes)
            .map_err(|_| "failed to generate recovery code".to_string())?;
        let raw = base32_encode(&bytes);
        debug_assert_eq!(raw.len(), RECOVERY_CODE_CHARS);
        codes.push(format!(
            "{}-{}-{}-{}",
            &raw[0..4],
            &raw[4..8],
            &raw[8..12],
            &raw[12..16]
        ));
    }
    Ok(codes)
}

/// Normalize a recovery code for comparison: uppercase, with dashes and all
/// whitespace removed.
pub fn normalize_recovery_code(code: &str) -> String {
    code.chars()
        .filter(|c| !c.is_whitespace() && *c != '-')
        .map(|c| c.to_ascii_uppercase())
        .collect()
}

/// SHA-256 hex hash of the normalized recovery code (the only form stored).
pub fn hash_recovery_code(code: &str) -> String {
    crate::auth::tokens::hash_token(&normalize_recovery_code(code))
}

/// Percent-encode a URI component: only RFC 3986 unreserved characters pass
/// through, every other UTF-8 byte becomes `%XX`.
pub fn percent_encode_component(value: &str) -> String {
    let mut out = String::with_capacity(value.len());
    for &byte in value.as_bytes() {
        if byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'.' | b'_' | b'~') {
            out.push(byte as char);
        } else {
            out.push_str(&format!("%{byte:02X}"));
        }
    }
    out
}

/// Build the otpauth URI for the dashboard issuer.
pub fn otpauth_uri(email: &str, secret_base32: &str) -> String {
    format!(
        "otpauth://totp/personal-dashboard:{}?secret={}&issuer=personal-dashboard&algorithm=SHA1&digits=6&period=30",
        percent_encode_component(email),
        secret_base32
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::HashSet;

    // -- RFC 4648 base32 vectors --

    #[test]
    fn base32_rfc4648_encode_and_decode_vectors() {
        let vectors = [
            ("", ""),
            ("f", "MY"),
            ("fo", "MZXQ"),
            ("foo", "MZXW6"),
            ("foob", "MZXW6YQ"),
            ("fooba", "MZXW6YTB"),
            ("foobar", "MZXW6YTBOI"),
        ];
        for (plain, encoded) in vectors {
            assert_eq!(base32_encode(plain.as_bytes()), encoded, "{plain:?}");
            assert_eq!(
                base32_decode(encoded).expect("valid base32"),
                plain.as_bytes(),
                "{encoded}"
            );
        }
        let secret = b"12345678901234567890";
        assert_eq!(base32_encode(secret), "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ");
        assert_eq!(
            base32_decode("GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ").expect("secret decode"),
            secret
        );
    }

    #[test]
    fn base32_decode_accepts_lowercase_and_padding_and_rejects_invalid() {
        assert_eq!(base32_decode("mzxw6===").expect("lowercase + padding"), b"foo");
        for bad in ["1", "0", "MZXW6!", "MZXW", "A", "ABC", "MZXW6Y"] {
            assert!(base32_decode(bad).is_err(), "{bad:?} must be rejected");
        }
    }

    // -- RFC 4226 / 6238 TOTP vectors --

    #[test]
    fn hotp_matches_rfc4226_vectors() {
        let secret = b"12345678901234567890";
        let expected = [
            "755224", "287082", "359152", "969429", "338314", "254676", "287922", "162583",
            "399871", "520489",
        ];
        for (counter, code) in expected.into_iter().enumerate() {
            assert_eq!(
                hotp_code(secret, counter as u64),
                code,
                "counter {counter}"
            );
        }
    }

    #[test]
    fn totp_matches_rfc6238_sha1_six_digit_truncations() {
        let secret = b"12345678901234567890";
        assert_eq!(totp_code_at(secret, 59), "287082");
        assert_eq!(totp_code_at(secret, 1_111_111_109), "081804");
        assert_eq!(totp_code_at(secret, 1_234_567_890), "005924");
        assert_eq!(totp_code_at(secret, 2_000_000_000), "279037");
        assert_eq!(totp_code_at(secret, 20_000_000_000), "353130");
    }

    #[test]
    fn verify_window_accepts_adjacent_steps_and_rejects_outside() {
        let secret = b"12345678901234567890";
        // Current time 59 s -> step 1; window is steps 0, 1, 2.
        let now = 59;
        assert_eq!(
            verify_totp_code(secret, &hotp_code(secret, 0), now, None),
            Some(0)
        );
        assert_eq!(
            verify_totp_code(secret, &hotp_code(secret, 1), now, None),
            Some(1)
        );
        assert_eq!(
            verify_totp_code(secret, &hotp_code(secret, 2), now, None),
            Some(2)
        );
        assert_eq!(
            verify_totp_code(secret, &hotp_code(secret, 3), now, None),
            None
        );
        assert_eq!(verify_totp_code(secret, "12345", now, None), None);
        assert_eq!(verify_totp_code(secret, "abcdef", now, None), None);
    }

    #[test]
    fn verify_rejects_replayed_or_older_steps_once_a_step_was_used() {
        let secret = b"12345678901234567890";
        let now = 59; // current step 1, window steps 0..=2
        let code_step_1 = hotp_code(secret, 1);
        let code_step_2 = hotp_code(secret, 2);
        assert_eq!(
            verify_totp_code(secret, &code_step_1, now, Some(1)),
            None,
            "the same step must be rejected as replay"
        );
        assert_eq!(
            verify_totp_code(secret, &hotp_code(secret, 0), now, Some(1)),
            None,
            "older steps must be rejected"
        );
        assert_eq!(
            verify_totp_code(secret, &code_step_2, now, Some(1)),
            Some(2),
            "a strictly newer step must still work"
        );
        assert_eq!(
            verify_totp_code(secret, &code_step_2, now, Some(2)),
            None
        );
    }

    #[test]
    fn generated_secret_is_20_bytes_and_base32_encodes_to_32_chars() {
        let secret = generate_totp_secret().expect("secret");
        assert_eq!(secret.len(), TOTP_SECRET_LEN);
        let encoded = base32_encode(&secret);
        assert_eq!(encoded.len(), 32);
        assert_eq!(base32_decode(&encoded).expect("decode"), secret);
        assert_ne!(generate_totp_secret().unwrap(), secret);
    }

    // -- AES-256-GCM secret encryption --

    #[test]
    fn aead_round_trip_and_failure_modes() {
        let key = [7u8; 32];
        let other_key = [8u8; 32];
        let user_id = Uuid::new_v4();
        let other_user = Uuid::new_v4();
        let secret = b"01234567890123456789";

        let ciphertext = encrypt_secret(&key, secret, &user_id).expect("encrypt");
        assert_ne!(ciphertext, base64::Engine::encode(&base64::engine::general_purpose::STANDARD, secret));
        assert_eq!(
            decrypt_secret(&key, &ciphertext, &user_id).expect("decrypt"),
            secret
        );
        // Fresh nonce on every call.
        assert_ne!(ciphertext, encrypt_secret(&key, secret, &user_id).expect("encrypt"));

        assert!(decrypt_secret(&other_key, &ciphertext, &user_id).is_err());
        assert!(decrypt_secret(&key, &ciphertext, &other_user).is_err());
        assert!(decrypt_secret(&key, "not-base64", &user_id).is_err());

        let mut tampered = ciphertext.into_bytes();
        let last = tampered.len() - 1;
        tampered[last] = if tampered[last] == b'A' { b'B' } else { b'A' };
        let tampered = String::from_utf8(tampered).unwrap();
        assert!(decrypt_secret(&key, &tampered, &user_id).is_err());
    }

    // -- Recovery codes --

    #[test]
    fn recovery_codes_have_required_shape_and_hash_normalization() {
        let codes = generate_recovery_codes().expect("codes");
        assert_eq!(codes.len(), RECOVERY_CODE_COUNT);
        let unique: HashSet<_> = codes.iter().collect();
        assert_eq!(unique.len(), RECOVERY_CODE_COUNT);
        for code in &codes {
            let parts: Vec<&str> = code.split('-').collect();
            assert_eq!(parts.len(), 4);
            assert!(parts.iter().all(|part| {
                part.len() == 4
                    && part
                        .bytes()
                        .all(|b| b.is_ascii_uppercase() || (b'2'..=b'7').contains(&b))
            }));
            let normalized = normalize_recovery_code(code);
            assert_eq!(normalized.len(), RECOVERY_CODE_CHARS);
            let hash = hash_recovery_code(code);
            assert_eq!(hash.len(), 64);
            assert!(hash.chars().all(|c| c.is_ascii_hexdigit()));
            assert_eq!(
                hash,
                hash_recovery_code(&normalized.to_lowercase()),
                "case/dash/space-insensitive hashing"
            );
            assert_eq!(
                hash,
                hash_recovery_code(&format!("  {}  ", code.replace('-', " ")))
            );
        }
        assert_ne!(
            hash_recovery_code(&codes[0]),
            hash_recovery_code(&codes[1])
        );
    }

    // -- otpauth URI --

    #[test]
    fn otpauth_uri_encodes_email_and_has_all_parameters() {
        let uri = otpauth_uri("owner+tag@example.com", "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ");
        assert_eq!(
            uri,
            "otpauth://totp/personal-dashboard:owner%2Btag%40example.com?secret=GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ&issuer=personal-dashboard&algorithm=SHA1&digits=6&period=30"
        );
        assert_eq!(percent_encode_component("a b/c~"), "a%20b%2Fc~");
    }
}
