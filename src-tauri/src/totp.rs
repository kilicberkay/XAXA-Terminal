//! RFC 6238 TOTP (SHA-1, 6 haneli, 30 sn) — sıfır harici bağımlılık.
use std::time::{SystemTime, UNIX_EPOCH};

use serde::Serialize;

use crate::types::CmdResult;

#[derive(Serialize, Clone, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct TotpCode {
    pub code: String,
    pub remaining_secs: u8,
}

/// Ham Base32 veya `otpauth://totp/...?secret=...` girdisinden normalize edilmiş Base32 sırrı çıkarır.
pub fn parse_secret(input: &str) -> CmdResult<String> {
    let trimmed = input.trim();
    let raw = if trimmed.to_ascii_lowercase().starts_with("otpauth://") {
        trimmed
            .split_once('?')
            .and_then(|(_, q)| {
                q.split('&')
                    .find_map(|pair| {
                        let (k, v) = pair.split_once('=')?;
                        k.eq_ignore_ascii_case("secret").then_some(v)
                    })
            })
            .ok_or("err.totp.invalidSecret")?
    } else {
        trimmed
    };
    let clean: String = raw
        .chars()
        .filter(|c| !c.is_whitespace() && *c != '-' && *c != '=')
        .map(|c| c.to_ascii_uppercase())
        .collect();
    if clean.len() < 8 || decode_base32(&clean).is_none() {
        return Err("err.totp.invalidSecret".into());
    }
    Ok(clean)
}

fn decode_base32(s: &str) -> Option<Vec<u8>> {
    let mut out = Vec::with_capacity((s.len() * 5) / 8);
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
    (!out.is_empty()).then_some(out)
}

fn sha1(data: &[u8]) -> [u8; 20] {
    let mut h: [u32; 5] = [0x6745_2301, 0xEFCD_AB89, 0x98BA_DCFE, 0x1032_5476, 0xC3D2_E1F0];
    let bit_len = (data.len() as u64) * 8;
    let mut msg = data.to_vec();
    msg.push(0x80);
    while msg.len() % 64 != 56 {
        msg.push(0);
    }
    msg.extend_from_slice(&bit_len.to_be_bytes());
    for chunk in msg.as_chunks::<64>().0 {
        let mut w = [0u32; 80];
        for i in 0..16 {
            w[i] = u32::from_be_bytes([chunk[i * 4], chunk[i * 4 + 1], chunk[i * 4 + 2], chunk[i * 4 + 3]]);
        }
        for i in 16..80 {
            w[i] = (w[i - 3] ^ w[i - 8] ^ w[i - 14] ^ w[i - 16]).rotate_left(1);
        }
        let [mut a, mut b, mut c, mut d, mut e] = h;
        for (i, &wi) in w.iter().enumerate() {
            let (f, k) = match i {
                0..=19 => ((b & c) | ((!b) & d), 0x5A82_7999u32),
                20..=39 => (b ^ c ^ d, 0x6ED9_EBA1u32),
                40..=59 => ((b & c) | (b & d) | (c & d), 0x8F1B_BCDC),
                _ => (b ^ c ^ d, 0xCA62_C1D6),
            };
            let temp = a.rotate_left(5).wrapping_add(f).wrapping_add(e).wrapping_add(k).wrapping_add(wi);
            e = d;
            d = c;
            c = b.rotate_left(30);
            b = a;
            a = temp;
        }
        h[0] = h[0].wrapping_add(a);
        h[1] = h[1].wrapping_add(b);
        h[2] = h[2].wrapping_add(c);
        h[3] = h[3].wrapping_add(d);
        h[4] = h[4].wrapping_add(e);
    }
    let mut out = [0u8; 20];
    for (i, word) in h.iter().enumerate() {
        out[i * 4..(i + 1) * 4].copy_from_slice(&word.to_be_bytes());
    }
    out
}

fn hmac_sha1(key: &[u8], msg: &[u8]) -> [u8; 20] {
    let mut k = [0u8; 64];
    if key.len() > 64 {
        k[..20].copy_from_slice(&sha1(key));
    } else {
        k[..key.len()].copy_from_slice(key);
    }
    let mut ipad = [0x36u8; 64];
    let mut opad = [0x5cu8; 64];
    for i in 0..64 {
        ipad[i] ^= k[i];
        opad[i] ^= k[i];
    }
    let mut inner = Vec::with_capacity(64 + msg.len());
    inner.extend_from_slice(&ipad);
    inner.extend_from_slice(msg);
    let inner_hash = sha1(&inner);
    let mut outer = Vec::with_capacity(84);
    outer.extend_from_slice(&opad);
    outer.extend_from_slice(&inner_hash);
    sha1(&outer)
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
        .map(|d| d.as_secs())
        .unwrap_or(0);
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
        assert_eq!(parse_secret("jbsw-y3dp ehpk 3pxp==").unwrap(), "JBSWY3DPEHPK3PXP");
        assert_eq!(
            parse_secret("otpauth://totp/Prod:root?secret=JBSWY3DPEHPK3PXP&issuer=Prod").unwrap(),
            "JBSWY3DPEHPK3PXP"
        );
        assert!(parse_secret("not-valid-1890!").is_err());
        assert!(parse_secret("ABCD").is_err());
    }
}
