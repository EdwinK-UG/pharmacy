//! Licence verification in the Rust layer (PLAN §14.3 layer 5).
//!
//! The web layer verifies the licence too (`@dawa/licensing`), and the command bus in `@dawa/core`
//! is what actually refuses sales. This second, independent verifier means a modified web bundle
//! cannot simply declare a forged licence valid: the desktop shell checks the same Ed25519
//! signature against public keys **compiled into the binary** (`DAWA_LICENCE_PUBKEYS`, set by the
//! installer CI job), never against keys the web layer hands it.
//!
//! The signature is over `"dawa-licence-v1\n" + canonical_json(licence without "sig")`. The
//! canonical form (sorted keys, no whitespace, integers only) must stay byte-identical to
//! `packages/licensing/src/canonical.ts`; `testdata/vectors.json` is checked by both sides.

use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine as _};
use ed25519_dalek::{Signature, VerifyingKey};
use serde::Serialize;
use serde_json::Value;
use sha2::{Digest, Sha256};

pub const SIGN_PREFIX: &str = "dawa-licence-v1\n";

/// Public keys baked in at build time, comma separated lowercase hex (never secret).
pub fn embedded_public_keys() -> Vec<String> {
    option_env!("DAWA_LICENCE_PUBKEYS")
        .unwrap_or("")
        .split(',')
        .map(|s| s.trim().to_lowercase())
        .filter(|s| !s.is_empty())
        .collect()
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct LicenceCheck {
    pub ok: bool,
    /// `malformed` | `unknown_key` | `bad_signature` | `seat_limit` | `no_trusted_keys`
    pub reason: Option<String>,
    /// True when this build has public keys compiled in. If false, the web layer's verdict stands.
    pub trust_embedded: bool,
    pub licence_id: Option<String>,
    pub legal_name: Option<String>,
    pub premises_licence_no: Option<String>,
    pub revision: Option<u64>,
}

impl LicenceCheck {
    fn fail(reason: &str, trust_embedded: bool) -> Self {
        LicenceCheck {
            ok: false,
            reason: Some(reason.to_string()),
            trust_embedded,
            licence_id: None,
            legal_name: None,
            premises_licence_no: None,
            revision: None,
        }
    }
}

/// JSON.stringify-compatible canonical form. Only integers are allowed as numbers.
pub fn canonical_json(value: &Value) -> Result<String, String> {
    let mut out = String::new();
    write_canonical(value, &mut out)?;
    Ok(out)
}

fn write_canonical(value: &Value, out: &mut String) -> Result<(), String> {
    match value {
        Value::Null => out.push_str("null"),
        Value::Bool(b) => out.push_str(if *b { "true" } else { "false" }),
        Value::Number(n) => {
            if n.is_f64() {
                return Err("only integers are allowed".into());
            }
            out.push_str(&n.to_string());
        }
        Value::String(s) => out.push_str(&serde_json::to_string(s).map_err(|e| e.to_string())?),
        Value::Array(items) => {
            out.push('[');
            for (i, item) in items.iter().enumerate() {
                if i > 0 {
                    out.push(',');
                }
                write_canonical(item, out)?;
            }
            out.push(']');
        }
        Value::Object(map) => {
            // Sort by UTF-16 code units, like JavaScript's default sort.
            let mut entries: Vec<(&String, &Value)> = map.iter().collect();
            entries.sort_by(|a, b| a.0.encode_utf16().cmp(b.0.encode_utf16()));
            out.push('{');
            for (i, (k, v)) in entries.iter().enumerate() {
                if i > 0 {
                    out.push(',');
                }
                out.push_str(&serde_json::to_string(k).map_err(|e| e.to_string())?);
                out.push(':');
                write_canonical(v, out)?;
            }
            out.push('}');
        }
    }
    Ok(())
}

fn hex_decode_32(hex: &str) -> Option<[u8; 32]> {
    if hex.len() != 64 || !hex.bytes().all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b)) {
        return None;
    }
    let mut out = [0u8; 32];
    for (i, chunk) in hex.as_bytes().chunks(2).enumerate() {
        let s = std::str::from_utf8(chunk).ok()?;
        out[i] = u8::from_str_radix(s, 16).ok()?;
    }
    Some(out)
}

fn key_id(public: &[u8; 32]) -> String {
    let digest = Sha256::digest(public);
    digest[..4].iter().map(|b| format!("{b:02x}")).collect()
}

/// Verifies `raw` (the licence file text) against `trusted` public keys (hex).
pub fn verify_licence_with(raw: &str, trusted: &[String]) -> LicenceCheck {
    let trust_embedded = !trusted.is_empty();
    if !trust_embedded {
        return LicenceCheck::fail("no_trusted_keys", false);
    }
    let Ok(Value::Object(mut obj)) = serde_json::from_str::<Value>(raw) else {
        return LicenceCheck::fail("malformed", true);
    };
    let Some(Value::String(sig_field)) = obj.remove("sig") else {
        return LicenceCheck::fail("malformed", true);
    };
    let Some(sig_b64) = sig_field.strip_prefix("ed25519:") else {
        return LicenceCheck::fail("malformed", true);
    };
    let Some(sig_bytes) = URL_SAFE_NO_PAD
        .decode(sig_b64)
        .ok()
        .and_then(|b| <[u8; 64]>::try_from(b.as_slice()).ok())
    else {
        return LicenceCheck::fail("malformed", true);
    };
    let signature = Signature::from_bytes(&sig_bytes);
    let Some(Value::String(kid)) = obj.get("kid").cloned() else {
        return LicenceCheck::fail("malformed", true);
    };
    let body = Value::Object(obj);
    let Ok(canonical) = canonical_json(&body) else {
        return LicenceCheck::fail("malformed", true);
    };
    let message = format!("{SIGN_PREFIX}{canonical}");

    let candidates: Vec<[u8; 32]> = trusted
        .iter()
        .filter_map(|k| hex_decode_32(k))
        .filter(|k| key_id(k) == kid)
        .collect();
    if candidates.is_empty() {
        return LicenceCheck::fail("unknown_key", true);
    }
    let verified = candidates.iter().any(|k| {
        VerifyingKey::from_bytes(k)
            .map(|vk| vk.verify_strict(message.as_bytes(), &signature).is_ok())
            .unwrap_or(false)
    });
    if !verified {
        return LicenceCheck::fail("bad_signature", true);
    }

    let seats = body.get("seats").and_then(Value::as_u64).unwrap_or(0);
    let devices = body
        .get("devices")
        .and_then(Value::as_array)
        .map(|d| d.len() as u64)
        .unwrap_or(0);
    if devices > seats {
        return LicenceCheck::fail("seat_limit", true);
    }
    let tenant = body.get("tenant");
    let text = |v: Option<&Value>, k: &str| {
        v.and_then(|t| t.get(k))
            .and_then(Value::as_str)
            .map(str::to_string)
    };
    LicenceCheck {
        ok: true,
        reason: None,
        trust_embedded: true,
        licence_id: body.get("licenceId").and_then(Value::as_str).map(str::to_string),
        legal_name: text(tenant, "legalName"),
        premises_licence_no: text(tenant, "premisesLicenceNo"),
        revision: body.get("revision").and_then(Value::as_u64),
    }
}

/// The licence id this installer was built for (PLAN §14.2: "that client's licence ID is embedded
/// in the build"), or none for a generic build. Traceability only; the licence FILE decides.
pub fn build_licence_id() -> Option<String> {
    option_env!("DAWA_LICENCE_ID")
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
}

#[tauri::command]
pub fn licence_build_id() -> Option<String> {
    build_licence_id()
}

/// Tauri command: the public keys compiled into this binary. The web layer uses THESE as its
/// trust roots in the desktop app, so a modified web bundle cannot add its own signer.
#[tauri::command]
pub fn licence_trusted_keys() -> Vec<String> {
    embedded_public_keys()
}

/// Tauri command: verify a licence against the keys compiled into this binary.
#[tauri::command]
pub fn licence_verify(raw: String) -> LicenceCheck {
    verify_licence_with(&raw, &embedded_public_keys())
}

#[cfg(test)]
mod tests {
    use super::*;

    const VECTORS: &str = include_str!("../../../../packages/licensing/testdata/vectors.json");

    fn vectors() -> Value {
        serde_json::from_str(VECTORS).expect("vectors.json parses")
    }

    fn pubkey() -> Vec<String> {
        vec![vectors()["publicKeyHex"].as_str().unwrap().to_string()]
    }

    #[test]
    fn canonical_json_matches_the_typescript_implementation() {
        for case in vectors()["canonical"].as_array().unwrap() {
            let expected = case["expected"].as_str().unwrap();
            assert_eq!(canonical_json(&case["value"]).unwrap(), expected);
        }
    }

    #[test]
    fn accepts_a_licence_signed_by_the_typescript_issuer() {
        let raw = vectors()["valid"].to_string();
        let r = verify_licence_with(&raw, &pubkey());
        assert!(r.ok, "{:?}", r.reason);
        assert!(r.trust_embedded);
        assert_eq!(r.premises_licence_no.as_deref(), Some("NDA/PRE/VEC/0001"));
        assert_eq!(r.revision, Some(2));
        assert!(r.legal_name.unwrap().contains("Ünïcode"));
    }

    #[test]
    fn rejects_an_edited_licence() {
        let raw = vectors()["tampered"].to_string();
        let r = verify_licence_with(&raw, &pubkey());
        assert!(!r.ok);
        assert_eq!(r.reason.as_deref(), Some("bad_signature"));
        assert_eq!(r.legal_name, None);
    }

    #[test]
    fn rejects_every_single_field_edit() {
        let valid = vectors()["valid"].clone();
        for (field, new) in [
            ("seats", Value::from(9)),
            ("maintenanceUntil", Value::from("2099-01-01")),
            ("licenceProfile", Value::from("drug_shop")),
            ("showAttribution", Value::from(false)),
        ] {
            let mut v = valid.clone();
            v[field] = new;
            assert_eq!(
                verify_licence_with(&v.to_string(), &pubkey()).reason.as_deref(),
                Some("bad_signature"),
                "{field}"
            );
        }
        let mut v = valid.clone();
        v["tenant"]["address"] = Value::from("Elsewhere");
        assert!(!verify_licence_with(&v.to_string(), &pubkey()).ok);
    }

    #[test]
    fn rejects_an_untrusted_key_and_missing_trust() {
        let raw = vectors()["valid"].to_string();
        let other = vec!["11".repeat(32)];
        assert_eq!(
            verify_licence_with(&raw, &other).reason.as_deref(),
            Some("unknown_key")
        );
        let none = verify_licence_with(&raw, &[]);
        assert_eq!(none.reason.as_deref(), Some("no_trusted_keys"));
        assert!(!none.trust_embedded);
    }

    #[test]
    fn rejects_malformed_input() {
        for raw in ["", "[]", "{\"sig\":1}", "{\"kid\":\"x\"}", "not json"] {
            let r = verify_licence_with(raw, &pubkey());
            assert!(!r.ok, "{raw}");
        }
    }
}
