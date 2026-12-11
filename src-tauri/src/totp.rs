//! RFC 6238 TOTP (SHA-1, 6 digits, 30 s) on the RustCrypto `hmac` + `sha1` crates.
use std::time::{SystemTime, UNIX_EPOCH};

use hmac::{Hmac, KeyInit, Mac};
use serde::Serialize;
use sha1::Sha1;
use zeroize::{Zeroize, Zeroizing};

use crate::types::CmdResult;

#[derive(Serialize, Clone, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct TotpCode {
    pub code: String,
    pub remaining_secs: u8,
}

/// Shortest accepted secret: 16 Base32 chars = 80 bits (the floor of common providers).
/// shortcut: RFC 4226 recommends 128 bits; many real services issue 80 bits, so a stricter limit would reject them.
const MIN_SECRET_CHARS: usize = 16;

/// Decodes `%XX` escapes; None on an invalid escape.
fn percent_decode(s: &str) -> Option<Zeroizing<String>> {
    let b = s.as_bytes();
    let mut out = Zeroizing::new(Vec::with_capacity(b.len()));
    let mut i = 0;
    while i < b.len() {
        if b[i] == b'%' {
            let hex = s.get(i + 1..i + 3)?;
            out.push(u8::from_str_radix(hex, 16).ok()?);
            i += 3;
        } else {
            out.push(b[i]);
            i += 1;
        }
    }
    // Validate the borrowed bytes first: a from_utf8 error must not drop the bytes without zeroing them.
    std::str::from_utf8(&out).ok()?;
    String::from_utf8(std::mem::take(&mut *out))
        .ok()
        .map(Zeroizing::new)
}

/// Extracts a normalized Base32 secret from raw Base32 or an `otpauth://totp/...?secret=...` input.
/// Only SHA-1 / 6 digits / 30 s is supported; URIs with other parameters are rejected so they don't silently yield wrong codes.
pub fn parse_secret(input: &str) -> CmdResult<Zeroizing<String>> {
    let trimmed = input.trim();
    let raw = if let Some(rest) = trimmed
        .get(..10)
        .filter(|p| p.eq_ignore_ascii_case("otpauth://"))
        .map(|_| &trimmed[10..])
    {
        let (path, query) = rest.split_once('?').ok_or("err.totp.invalidSecret")?;
        if !path
            .split('/')
            .next()
            .is_some_and(|h| h.eq_ignore_ascii_case("totp"))
        {
            return Err("err.totp.unsupported".into());
        }
        let mut secret = None;
        for (k, v) in query.split('&').filter_map(|pair| pair.split_once('=')) {
            let supported = match k.to_ascii_lowercase().as_str() {
                "secret" => {
                    secret = Some(percent_decode(v).ok_or("err.totp.invalidSecret")?);
                    true
                }
                "algorithm" => v.eq_ignore_ascii_case("SHA1"),
                "digits" => v == "6",
                "period" => v == "30",
                _ => true,
            };
            if !supported {
                return Err("err.totp.unsupported".into());
            }
        }
        secret.ok_or("err.totp.invalidSecret")?
    } else {
        Zeroizing::new(trimmed.to_string())
    };
    let clean: Zeroizing<String> = Zeroizing::new(
        raw.chars()
            .filter(|c| !c.is_whitespace() && *c != '-' && *c != '=')
            .map(|c| c.to_ascii_uppercase())
            .collect(),
    );
    if clean.len() < MIN_SECRET_CHARS || decode_base32(&clean).is_none() {
        return Err("err.totp.invalidSecret".into());
    }
    Ok(clean)
}

fn decode_base32(s: &str) -> Option<Zeroizing<Vec<u8>>> {
    let mut out = Zeroizing::new(Vec::with_capacity((s.len() * 5) / 8));
    let mut buf: u32 = 0;
    let mut bits: u8 = 0;
    for b in s.bytes() {
        let val = match b {
            b'A'..=b'Z' => b - b'A',
            b'2'..=b'7' => b - b'2' + 26,
            _ => return None,
        };
        buf = (buf << 5) | u32::from(val);
        bits += 5;
        if bits >= 8 {
            bits -= 8;
            out.push((buf >> bits) as u8);
        }
    }
    buf.zeroize();
    (!out.is_empty()).then_some(out)
}

/// HMAC-SHA1 (RFC 2104). The `zeroize` features of hmac/sha1 wipe the key-derived hash states on drop.
pub(crate) fn hmac_sha1(key: &[u8], msg: &[u8]) -> [u8; 20] {
    let mut mac = Hmac::<Sha1>::new_from_slice(key).expect("HMAC accepts any key size");
    mac.update(msg);
    mac.finalize().into_bytes().into()
}

pub fn generate_at(secret_b32: &str, unix_secs: u64) -> CmdResult<TotpCode> {
    let key = decode_base32(secret_b32).ok_or("err.totp.invalidSecret")?;
    let counter = unix_secs / 30;
    let remaining_secs = (30 - (unix_secs % 30)) as u8;
    let digest = hmac_sha1(&key, &counter.to_be_bytes());
    let offset = (digest[19] & 0x0f) as usize;
    let bin_code = (u32::from(digest[offset] & 0x7f) << 24)
        | (u32::from(digest[offset + 1]) << 16)
        | (u32::from(digest[offset + 2]) << 8)
        | u32::from(digest[offset + 3]);
    Ok(TotpCode {
        code: format!("{:06}", bin_code % 1_000_000),
        remaining_secs,
    })
}

pub fn generate_now(secret_b32: &str) -> CmdResult<TotpCode> {
    let secs = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_err(|_| "err.totp.clock")?
        .as_secs();
    generate_at(secret_b32, secs)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rfc6238_sha1_vectors() {
        // RFC 6238 test key: "12345678901234567890" -> Base32: GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ
        let secret = "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ";
        assert_eq!(generate_at(secret, 59).unwrap().code, "287082");
        assert_eq!(generate_at(secret, 1111111109).unwrap().code, "081804");
        assert_eq!(generate_at(secret, 1234567890).unwrap().code, "005924");
    }

    #[test]
    fn parses_raw_and_otpauth_uri() {
        assert_eq!(
            parse_secret("jbsw-y3dp ehpk 3pxp==").unwrap().as_str(),
            "JBSWY3DPEHPK3PXP"
        );
        assert_eq!(
            parse_secret("otpauth://totp/Prod:root?secret=JBSWY3DPEHPK3PXP&issuer=Prod")
                .unwrap()
                .as_str(),
            "JBSWY3DPEHPK3PXP"
        );
        assert!(parse_secret("not-valid-1890!").is_err());
        assert!(parse_secret("ABCD").is_err());
        assert!(
            parse_secret("JBSWY3DP").is_err(),
            "40-bit secret is too short"
        );
    }

    #[test]
    fn otpauth_parameters_checked() {
        let ok = |u: &str| parse_secret(u).map(|s| s.to_string());
        assert_eq!(
            ok("OTPAUTH://TOTP/x?secret=JBSWY3DPEHPK3PXP%3D%3D&algorithm=SHA1&digits=6&period=30")
                .unwrap(),
            "JBSWY3DPEHPK3PXP"
        );
        for bad in [
            "otpauth://hotp/x?secret=JBSWY3DPEHPK3PXP&counter=1",
            "otpauth://totp/x?secret=JBSWY3DPEHPK3PXP&algorithm=SHA256",
            "otpauth://totp/x?secret=JBSWY3DPEHPK3PXP&digits=8",
            "otpauth://totp/x?secret=JBSWY3DPEHPK3PXP&period=60",
        ] {
            assert_eq!(ok(bad).unwrap_err(), "err.totp.unsupported", "{bad}");
        }
        assert_eq!(
            ok("otpauth://totp/x?secret=JBSW%ZZ").unwrap_err(),
            "err.totp.invalidSecret"
        );
        assert_eq!(
            ok("otpauth://totp/x?issuer=a").unwrap_err(),
            "err.totp.invalidSecret"
        );
    }
}
