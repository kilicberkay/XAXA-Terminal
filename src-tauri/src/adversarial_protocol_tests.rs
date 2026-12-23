//! Adversarial protocol, parser fuzzing, and path-traversal invariant tests.
//!
//! All fuzzers use deterministic SplitMix64 PRNG seeds so failures are 100% reproducible,
//! cross-platform, fast (< 3s total), and zero-flake.

use std::io::Write as _;
use std::path::Path;

use flate2::write::ZlibEncoder;
use flate2::{Compress, Compression, Decompress, FlushCompress};
use url::Url;

use crate::{
    drag_out, forward, fs_local, ftp, git, importers, known_hosts, profiles, rdp, s3, scp, sftp,
    ssh, sshconfig, tls, totp, types, vnc, vnc_codec, webdav, x11,
};

// ---------- Deterministic PRNG & Mutation Helpers ----------

struct Rng(u64);

impl Rng {
    const fn new(seed: u64) -> Self {
        Self(seed)
    }

    fn next_u64(&mut self) -> u64 {
        self.0 = self.0.wrapping_add(0x9E37_79B9_7F4A_7C15);
        let mut z = self.0;
        z = (z ^ (z >> 30)).wrapping_mul(0xBF58_476D_1CE4_E5B9);
        z = (z ^ (z >> 27)).wrapping_mul(0x94D0_49BB_1331_11EB);
        z ^ (z >> 31)
    }

    fn next_u32(&mut self) -> u32 {
        self.next_u64() as u32
    }

    fn next_u8(&mut self) -> u8 {
        self.next_u64() as u8
    }

    fn range(&mut self, upper: usize) -> usize {
        if upper == 0 {
            0
        } else {
            (self.next_u64() as usize) % upper
        }
    }

    fn next_bool(&mut self) -> bool {
        self.next_u64() & 1 == 1
    }

    fn bytes(&mut self, max_len: usize) -> Vec<u8> {
        let len = self.range(max_len + 1);
        let mut out = Vec::with_capacity(len);
        for _ in 0..len {
            out.push(self.next_u8());
        }
        out
    }

    fn mutate(&mut self, base: &[u8], max_edits: usize) -> Vec<u8> {
        let mut out = base.to_vec();
        let edits = 1 + self.range(max_edits.max(1));
        for _ in 0..edits {
            match self.range(6) {
                0 if !out.is_empty() => {
                    let i = self.range(out.len());
                    out[i] ^= 1u8 << (self.range(8));
                }
                1 if !out.is_empty() => {
                    let i = self.range(out.len());
                    const INTERESTING: [u8; 12] = [
                        0x00, 0x01, 0x09, 0x0A, 0x0D, 0x20, 0x25, 0x2F, 0x5C, 0x7F, 0x80, 0xFF,
                    ];
                    out[i] = INTERESTING[self.range(INTERESTING.len())];
                }
                2 if out.len() < 4096 => {
                    let i = self.range(out.len() + 1);
                    out.insert(i, self.next_u8());
                }
                3 if !out.is_empty() => {
                    let i = self.range(out.len());
                    out.remove(i);
                }
                4 if !out.is_empty() => {
                    let cut = self.range(out.len());
                    out.truncate(cut);
                }
                _ if !out.is_empty() && out.len() < 2048 => {
                    let start = self.range(out.len());
                    let end = (start + 1 + self.range(16)).min(out.len());
                    let chunk = out[start..end].to_vec();
                    let at = self.range(out.len() + 1);
                    out.splice(at..at, chunk);
                }
                _ => {}
            }
        }
        out
    }

    fn adversarial_string(&mut self, max_tokens: usize) -> String {
        const TOKENS: &[&str] = &[
            "a", "Z", "0", "9", ".", "..", "../", "..\\", "/", "\\", "\\\\", "//", ":", ";", "=",
            "%", "%%", "%h", "%p", "%r", "%2e%2e", "%00", "%ff", "\"", "'", "`", "$", "|", "&",
            "<", ">", "?", "*", "!", "#", "[", "]", "@", " ", "\t", "\r", "\n", "\0", "\x1b",
            "\x7f", "é", "İ", "🦀", "\u{feff}", "\u{fffd}", "CON", "NUL", "__PIPE__", "dword:",
            "<!--", "-->",
        ];
        let count = self.range(max_tokens + 1);
        let mut s = String::new();
        for _ in 0..count {
            s.push_str(TOKENS[self.range(TOKENS.len())]);
        }
        s
    }
}

fn zlib_compress(data: &[u8]) -> Vec<u8> {
    let mut enc = ZlibEncoder::new(Vec::new(), Compression::fast());
    enc.write_all(data).unwrap();
    enc.finish().unwrap()
}

fn zlib_sync(enc: &mut Compress, data: &[u8]) -> Vec<u8> {
    let mut out = Vec::with_capacity(data.len() + 64);
    enc.compress_vec(data, &mut out, FlushCompress::Sync)
        .unwrap();
    out
}

// =========================================================================
// 1. VNC CODEC & RFB PROTOCOL FUZZING
// =========================================================================

#[test]
fn vnc_zrle_fuzz_never_panics_and_sets_opaque_alpha() {
    let mut rng = Rng::new(0x564E_435A_524C_4501);
    let dims: &[(usize, usize)] = &[
        (0, 0),
        (1, 0),
        (0, 1),
        (1, 1),
        (2, 2),
        (3, 2),
        (7, 5),
        (16, 16),
        (64, 1),
        (1, 64),
        (65, 2),
        (2, 65),
        (65, 65),
        (129, 3),
    ];

    // Targeted invalid subencodings & overflowing RLE runs
    for &(w, h) in &[(3, 2), (64, 64), (1, 1)] {
        let mut out = vec![0u8; w * h * 4];
        for bad_sub in [17u8, 18, 64, 127, 129] {
            assert!(
                vnc_codec::decode_zrle(&[bad_sub, 1, 2, 3, 4], w, h, &mut out).is_err(),
                "subencoding {bad_sub} must fail"
            );
        }
        // Huge chained 0xFF run-length bytes: must return Err without overflow or hang
        let mut huge_run = vec![128, 10, 20, 30];
        huge_run.extend(std::iter::repeat_n(255u8, 64));
        huge_run.push(0);
        assert!(vnc_codec::decode_zrle(&huge_run, w, h, &mut out).is_err());

        // Out-of-bounds palette index in packed palette (sub=3 -> 2-bit index 3 out of 3)
        let bad_pal = [3u8, 1, 2, 3, 4, 5, 6, 7, 8, 9, 0xFF, 0xFF, 0xFF];
        assert!(vnc_codec::decode_zrle(&bad_pal, w, h, &mut out).is_err());

        // Out-of-bounds palette index in palette RLE (sub=130 -> 2 colors, index 5)
        let bad_prle = [130u8, 1, 2, 3, 4, 5, 6, 5];
        assert!(vnc_codec::decode_zrle(&bad_prle, w, h, &mut out).is_err());
    }

    // 500 seeded random & structured payloads across edge dimensions
    for i in 0..500 {
        let (w, h) = dims[i % dims.len()];
        let mut out = vec![0u8; w * h * 4];
        let payload = if i % 3 == 0 {
            let mut p = vec![match rng.range(7) {
                0 => 0,
                1 => 1,
                2 => (2 + rng.range(15)) as u8,
                3 => 128,
                4 => (130 + rng.range(126)) as u8,
                5 => 129,
                _ => rng.next_u8(),
            }];
            p.extend(rng.bytes(256));
            p
        } else {
            rng.bytes(384)
        };
        if vnc_codec::decode_zrle(&payload, w, h, &mut out).is_ok() {
            assert!(
                out.as_chunks::<4>().0.iter().all(|px| px[3] == 0xFF),
                "decoded ZRLE pixels must be opaque (seed iter {i})"
            );
        }
    }
}

#[tokio::test]
async fn vnc_read_zrle_bounds_memory_and_survives_fuzz() {
    let mut dec = Decompress::new(true);

    // Huge dimensions exceeding MAX_FRAME_BYTES must be rejected before reading/allocating
    for (w, h) in [(u16::MAX, u16::MAX), (4097, 4096), (16384, 1025)] {
        let err = vnc_codec::read_zrle(&mut [].as_slice(), &mut dec, (0, 0, w, h))
            .await
            .unwrap_err();
        assert_eq!(err.kind(), std::io::ErrorKind::InvalidData);
    }

    // Huge zlen exceeding MAX_FRAME_BYTES must be rejected immediately without allocating
    for huge in [(vnc::MAX_FRAME_BYTES as u32) + 1, u32::MAX] {
        let wire = huge.to_be_bytes();
        let err = vnc_codec::read_zrle(&mut wire.as_slice(), &mut dec, (0, 0, 1, 1))
            .await
            .unwrap_err();
        assert_eq!(err.kind(), std::io::ErrorKind::InvalidData);
    }

    // Zlib bomb: 2 MiB of zeros compressed to ~2 KiB for a 1x1 rect must be rejected by inflate_all cap
    let bomb = zlib_compress(&vec![0u8; 2 * 1024 * 1024]);
    let mut bomb_wire = (bomb.len() as u32).to_be_bytes().to_vec();
    bomb_wire.extend_from_slice(&bomb);
    let mut bomb_dec = Decompress::new(true);
    let err = vnc_codec::read_zrle(&mut bomb_wire.as_slice(), &mut bomb_dec, (0, 0, 1, 1))
        .await
        .unwrap_err();
    assert_eq!(err.kind(), std::io::ErrorKind::InvalidData);

    // 250 deterministic random & mutated wire inputs (both raw and zlib-wrapped)
    let mut rng = Rng::new(0x564E_4352_4541_4402);
    for i in 0..250 {
        let mut d = Decompress::new(true);
        let w = [0u16, 1, 2, 7, 64, 65][rng.range(6)];
        let h = [0u16, 1, 2, 5, 64, 65][rng.range(6)];
        let wire = if i % 2 == 0 {
            let body = rng.bytes(160);
            let z = zlib_compress(&body);
            let mut v = (z.len() as u32).to_be_bytes().to_vec();
            v.extend_from_slice(&z);
            v
        } else {
            let body = rng.bytes(128);
            let mut v = (body.len() as u32).to_be_bytes().to_vec();
            v.extend_from_slice(&body);
            if rng.next_bool() && !v.is_empty() {
                let cut = rng.range(v.len());
                v.truncate(cut);
            }
            v
        };
        if let Ok(frame) = vnc_codec::read_zrle(&mut wire.as_slice(), &mut d, (1, 2, w, h)).await {
            assert_eq!(frame[0], vnc::OP_RECT);
            assert_eq!(
                frame.len(),
                vnc::RECT_HEADER_LEN + usize::from(w) * usize::from(h) * 4
            );
        }
    }
}

#[tokio::test]
async fn vnc_read_tight_bounds_memory_and_survives_fuzz() {
    let mut streams = vnc_codec::TightStreams::default();

    // Oversized dimensions rejected before touching reader
    for (w, h) in [(u16::MAX, u16::MAX), (5000, 5000), (4096, 4097)] {
        let err = vnc_codec::read_tight(&mut [].as_slice(), &mut streams, (0, 0, w, h))
            .await
            .unwrap_err();
        assert_eq!(err.kind(), std::io::ErrorKind::InvalidData);
    }

    // Unsupported compression nibbles 10..=15
    for hi in 10u8..=15 {
        let ctl = [hi << 4];
        assert!(
            vnc_codec::read_tight(&mut ctl.as_slice(), &mut streams, (0, 0, 2, 2))
                .await
                .is_err()
        );
    }

    // Unknown Tight filters 3..=255
    for filter in [3u8, 4, 127, 255] {
        let wire = [0x40u8, filter];
        assert!(
            vnc_codec::read_tight(&mut wire.as_slice(), &mut streams, (0, 0, 2, 2))
                .await
                .is_err()
        );
    }

    // 1-color packed palette with out-of-range bit 1 -> must return InvalidData
    let bad_1color = [0x40u8, 1, 0, 10, 20, 30, 0x80];
    assert!(
        vnc_codec::read_tight(&mut bad_1color.as_slice(), &mut streams, (0, 0, 2, 1))
            .await
            .is_err()
    );

    // Truncated 2-byte and 3-byte compact lengths in JPEG mode
    for truncated in [
        &[0x90u8, 0x80][..],
        &[0x90u8, 0x80, 0x80][..],
        &[0x90u8][..],
    ] {
        assert!(
            vnc_codec::read_tight(&mut &truncated[..], &mut streams, (0, 0, 4, 4))
                .await
                .is_err()
        );
    }

    // Tight zlib bomb on copy filter for 4x4 rect (raw_len = 48 >= 12)
    let mut enc = Compress::new(Compression::fast(), true);
    let bomb = zlib_sync(&mut enc, &vec![0xAA; 128 * 1024]);
    let mut wire = vec![0x01u8]; // reset stream 0, copy filter, stream 0
    // Encode compact_len for bomb.len()
    let n = bomb.len();
    if n < 0x80 {
        wire.push(n as u8);
    } else {
        wire.push(((n & 0x7F) as u8) | 0x80);
        wire.push(((n >> 7) & 0x7F) as u8);
    }
    wire.extend_from_slice(&bomb);
    // decompress_zlib_rect stops at expected_len=48 without allocating 128 KiB
    let res = vnc_codec::read_tight(&mut wire.as_slice(), &mut streams, (0, 0, 4, 4)).await;
    if let Ok(frame) = res {
        assert_eq!(frame.len(), vnc::RECT_HEADER_LEN + 4 * 4 * 4);
    }

    // 300 seeded random & mutated Tight packets across all subencodings and sizes
    let mut rng = Rng::new(0x5449_4748_5446_555A);
    for _ in 0..300 {
        let mut st = vnc_codec::TightStreams::default();
        let w = [0u16, 1, 2, 4, 9, 17][rng.range(6)];
        let h = [0u16, 1, 2, 4, 5][rng.range(5)];
        let wire = rng.bytes(200);
        if let Ok(frame) = vnc_codec::read_tight(&mut wire.as_slice(), &mut st, (3, 4, w, h)).await
        {
            assert!(frame.len() >= vnc::RECT_HEADER_LEN);
            assert!(frame[0] == vnc::OP_RECT || frame[0] == vnc_codec::OP_JPEG);
        }
    }
}

#[test]
fn vnc_ungradient_zlib_des_and_quality_adversarial() {
    let mut rng = Rng::new(0x564E_434D_4953_4303);

    // ungradient edge dimensions and wrapping boundary residuals
    for &(w, h) in &[(0, 0), (1, 0), (0, 1), (1, 1), (1, 17), (17, 1), (13, 11)] {
        let mut data = vec![0u8; w * h * 3];
        for b in &mut data {
            *b = [0x00, 0x01, 0x7F, 0x80, 0xFE, 0xFF][rng.range(6)];
        }
        let mut out = vec![0u8; w * h * 4];
        vnc_codec::ungradient(&data, w, h, &mut out);
        assert!(out.as_chunks::<4>().0.iter().all(|px| px[3] == 0xFF));
    }

    // decompress_zlib_rect: empty, corrupt, truncated, under-producing, and bomb
    let mut dec = Decompress::new(true);
    assert!(vnc::decompress_zlib_rect(&mut dec, b"ignored", &mut []).is_ok());

    let short = zlib_compress(b"abc");
    let mut out = [0u8; 16];
    assert!(vnc::decompress_zlib_rect(&mut Decompress::new(true), &short, &mut out).is_err());

    let bomb = zlib_compress(&vec![0x55; 256 * 1024]);
    let mut small = [0u8; 32];
    assert!(vnc::decompress_zlib_rect(&mut Decompress::new(true), &bomb, &mut small).is_ok());
    assert!(small.iter().all(|&b| b == 0x55));

    for _ in 0..200 {
        let garbage = rng.bytes(128);
        let mut buf = vec![0u8; rng.range(64)];
        let _ = vnc::decompress_zlib_rect(&mut Decompress::new(true), &garbage, &mut buf);
    }

    // VNC DES key truncation (>8 bytes ignored) and challenge encryption
    assert_eq!(
        *vnc::vnc_des_key("12345678extra"),
        *vnc::vnc_des_key("12345678")
    );
    assert_eq!(*vnc::vnc_des_key(""), [0u8; 8]);
    let ch = [
        0x00, 0xFF, 0x55, 0xAA, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12,
    ];
    for pw in ["", "a", "12345678", "p\0w", "çğüşİı🦀longpassword"] {
        let enc1 = vnc::vnc_des_encrypt(pw, &ch);
        let enc2 = vnc::vnc_des_encrypt(pw, &ch);
        assert_eq!(enc1, enc2);
    }

    // VncQuality::for_rate with NaN, infinities, negative & extreme floats
    for q in [
        vnc::VncQuality::Lossless,
        vnc::VncQuality::High,
        vnc::VncQuality::Low,
    ] {
        assert_eq!(q.for_rate(f64::NAN), q);
        let _ = q.for_rate(f64::NEG_INFINITY);
        let _ = q.for_rate(f64::INFINITY);
        let _ = q.for_rate(-1.0);
        let _ = q.for_rate(0.0);
        let _ = q.for_rate(f64::MAX);
    }

    // Frame header helpers
    let cr = vnc::encode_copyrect_frame(u16::MAX, 0, 1, u16::MAX, 42, 99);
    assert_eq!(cr.len(), 13);
    let rs = vnc::encode_resize_frame(0, u16::MAX);
    assert_eq!(rs, [vnc::OP_RESIZE, 0, 0, 0xFF, 0xFF]);
    let mut rect = vnc::new_rect_frame(1, 2, 2, 1, 8);
    vnc::set_opaque(&mut rect);
    assert_eq!(rect[vnc::RECT_HEADER_LEN + 3], 0xFF);
    assert_eq!(rect[vnc::RECT_HEADER_LEN + 7], 0xFF);
}

#[test]
fn vnc_ext_clipboard_fuzz_and_allocation_bombs() {
    // Truncated payloads (< 4 bytes) must fail
    for n in 0..4 {
        assert!(vnc_codec::handle_ext_clip(&vec![0u8; n], None, true).is_err());
    }

    // Allocation bomb inside EXT_PROVIDE: claimed uncompressed length > MAX_CUT_TEXT_LEN + 1
    const EXT_PROVIDE_TEXT: u32 = (1 << 28) | 1;
    for claimed in [(vnc::MAX_CUT_TEXT_LEN as u32) + 2, u32::MAX] {
        let z = zlib_compress(&claimed.to_be_bytes());
        let mut payload = EXT_PROVIDE_TEXT.to_be_bytes().to_vec();
        payload.extend_from_slice(&z);
        assert_eq!(
            vnc_codec::handle_ext_clip(&payload, None, true).unwrap(),
            vnc_codec::ExtClipAction::TooLarge
        );
    }

    // Zero-length EXT_PROVIDE body -> Ok(Text(""))
    let z_zero = zlib_compress(&0u32.to_be_bytes());
    let mut zero_payload = EXT_PROVIDE_TEXT.to_be_bytes().to_vec();
    zero_payload.extend_from_slice(&z_zero);
    assert_eq!(
        vnc_codec::handle_ext_clip(&zero_payload, None, true).unwrap(),
        vnc_codec::ExtClipAction::Text(String::new())
    );

    // Invalid UTF-8 + CRLF + trailing NUL inside EXT_PROVIDE -> lossy UTF-8 without panic
    let raw_bytes = b"\xFF\xFEhi\r\nthere\0";
    let mut body = (raw_bytes.len() as u32).to_be_bytes().to_vec();
    body.extend_from_slice(raw_bytes);
    let mut bad_utf8 = EXT_PROVIDE_TEXT.to_be_bytes().to_vec();
    bad_utf8.extend_from_slice(&zlib_compress(&body));
    let vnc_codec::ExtClipAction::Text(decoded) =
        vnc_codec::handle_ext_clip(&bad_utf8, None, true).unwrap()
    else {
        panic!("expected ExtClipAction::Text");
    };
    assert!(decoded.ends_with("hi\nthere"));
    assert!(!decoded.contains('\0'));

    // Clipboard size limit edge cases (LF expands to CRLF)
    let lf_half = "\n".repeat(vnc::MAX_CUT_TEXT_LEN / 2);
    assert!(!vnc_codec::ext_text_fits(&lf_half));
    assert!(vnc_codec::ext_provide(&lf_half).is_err());

    let ok_exact = "a".repeat(vnc::MAX_CUT_TEXT_LEN - 1);
    assert!(vnc_codec::ext_text_fits(&ok_exact));
    let too_big = "a".repeat(vnc::MAX_CUT_TEXT_LEN);
    assert!(!vnc_codec::ext_text_fits(&too_big));
    assert!(vnc_codec::ext_provide(&too_big).is_err());

    // is_ext_provide on short slices
    for n in 0..16 {
        assert!(!vnc_codec::is_ext_provide(&vec![0u8; n]));
    }
    assert!(vnc_codec::is_ext_provide(
        &vnc_codec::ext_provide("ok").unwrap()
    ));
    assert!(!vnc_codec::is_ext_provide(&vnc_codec::ext_caps()));
    assert!(!vnc_codec::is_ext_provide(&vnc_codec::ext_notify(true)));
    assert!(!vnc_codec::is_ext_provide(&vnc_codec::ext_notify(false)));

    // 300 seeded random payloads
    let mut rng = Rng::new(0x434C_4950_4655_5A5A);
    for i in 0..300 {
        let mut payload = rng.bytes(128);
        if i % 3 == 0 && payload.len() >= 4 {
            payload[..4].copy_from_slice(&EXT_PROVIDE_TEXT.to_be_bytes());
        }
        let pending = if i % 2 == 0 {
            Some("hello\nworld")
        } else {
            None
        };
        let _ = vnc_codec::handle_ext_clip(&payload, pending, true);
    }
}

// =========================================================================
// 2. SSHCONFIG GLOB, PROXYCOMMAND, HOST & KNOWN_HOSTS FUZZING
// =========================================================================

#[test]
fn sshconfig_glob_adversarial_and_no_catastrophic_backtracking() {
    // Classic exponential-backtracking killer pattern must finish instantaneously
    let evil_pattern = "*a".repeat(40) + "b";
    let evil_text = "a".repeat(400);
    assert!(!sshconfig::glob(&evil_pattern, &evil_text));
    assert!(sshconfig::glob(&evil_pattern, &(evil_text.clone() + "b")));

    // Boundary & Unicode cases
    assert!(sshconfig::glob("", ""));
    assert!(sshconfig::glob("****", ""));
    assert!(!sshconfig::glob("?", ""));
    assert!(sshconfig::glob("?", "🦀"));
    assert!(sshconfig::glob("?é*", "🦀éxyz"));
    assert!(!sshconfig::glob("a\0b", "a\0c"));
    assert!(sshconfig::glob("a\0*", "a\0c"));

    // 500 seeded random (pattern, text) fuzz pairs
    let mut rng = Rng::new(0x474C_4F42_5353_4804);
    for _ in 0..500 {
        let pat = rng.adversarial_string(12);
        let txt = rng.adversarial_string(12);
        let _ = sshconfig::glob(&pat, &txt);
        // Note: `glob("*", "*a")` fails when text contains `*` (see bug_repro_sshconfig_glob_literal_star_in_text)
        if !txt.contains('*') {
            assert!(sshconfig::glob("*", &txt));
        }
        if !txt.contains(['*', '?']) {
            assert!(sshconfig::glob(&txt, &txt));
        }
    }
}

/// BUG REPRODUCER (Stage 2):
/// `sshconfig::glob` in `src-tauri/src/sshconfig.rs:649` checks `p[i] == s[j]` before
/// checking `p[i] == '*'`. When the text itself contains a literal `'*'` (e.g. a filename
/// `*foo.conf` on Unix or a Host pattern match), `'*'` in `pattern` is consumed as a literal
/// single-character match without recording `star = Some(i)`, so `glob("*", "*a")` and
/// `glob("*.conf", "*foo.conf")` erroneously return `false`!
#[test]
fn bug_repro_sshconfig_glob_literal_star_in_text() {
    assert!(sshconfig::glob("*", "*a"));
    assert!(sshconfig::glob("*.conf", "*foo.conf"));
}

#[test]
fn ssh_valid_host_proxy_command_and_bind_host_fuzz() {
    // valid_host boundary & injection tests
    assert!(!ssh::valid_host(""));
    assert!(ssh::valid_host(&"a".repeat(255)));
    assert!(!ssh::valid_host(&"a".repeat(256)));
    for bad in [
        "host name",
        "host\tname",
        "host\nname",
        "host\rname",
        "host\0name",
        "host\x1bname",
        "a,b",
        "a#b",
        "a*b",
        "a?b",
        "!bad",
        "[::1]",
        "user@host",
        "a/b",
        "a\\b",
        "../etc",
    ] {
        assert!(!ssh::valid_host(bad), "valid_host must reject {bad:?}");
    }
    for ok in [
        "example.com",
        "192.0.2.1",
        "2001:db8::1",
        "::1",
        "my-host_1",
    ] {
        assert!(ssh::valid_host(ok), "valid_host must accept {ok:?}");
    }

    // parse_proxy_command adversarial inputs
    for bad_cmd in [
        "",
        "   ",
        "\"\"",
        "''",
        "nc \"unclosed %h %p",
        "nc 'unclosed %h %p",
        "nc %h %p\0",
        "nc %h\n%p",
        "nc %h\r%p",
        "nc %z %h %p",
        "nc %",
        &format!("nc {}", "a".repeat(510)),
    ] {
        assert!(
            ssh::parse_proxy_command(bad_cmd, "example.com", 22, "alice").is_err(),
            "parse_proxy_command must reject {bad_cmd:?}"
        );
    }
    // Invalid host/port/user rejected when referenced by tokens
    assert!(ssh::parse_proxy_command("nc %h %p", "bad host", 22, "alice").is_err());
    assert!(ssh::parse_proxy_command("nc %h %p", "a\0b", 22, "alice").is_err());
    assert!(ssh::parse_proxy_command("nc %h %p", "example.com", 0, "alice").is_err());
    assert!(ssh::parse_proxy_command("ssh -l %r %h", "example.com", 22, "").is_err());
    assert!(ssh::parse_proxy_command("ssh -l %r %h", "example.com", 22, "a b").is_err());
    assert!(ssh::parse_proxy_command("ssh -l %r %h", "example.com", 22, "a\0b").is_err());

    // Shell metacharacters stay literal arguments (no shell execution)
    let (prog, args) = ssh::parse_proxy_command(
        "nc -X connect $(id) 'a;b|c' %% %h %p %r",
        "srv.test",
        2222,
        "bob",
    )
    .unwrap();
    assert_eq!(prog, "nc");
    assert_eq!(
        args,
        vec![
            "-X", "connect", "$(id)", "a;b|c", "%", "srv.test", "2222", "bob"
        ]
    );

    // 400 seeded random ProxyCommand strings
    let mut rng = Rng::new(0x5052_4F58_5943_4D44);
    for _ in 0..400 {
        let cmd = rng.adversarial_string(16);
        let host = rng.adversarial_string(4);
        let user = rng.adversarial_string(4);
        let port = rng.next_u32() as u16;
        if let Ok((prog, _args)) = ssh::parse_proxy_command(&cmd, &host, port, &user) {
            assert!(!prog.is_empty());
        }
        let _ = ssh::valid_host(&host);
        let _ = forward::parse_bind_host(&host);
    }

    // expand_tilde invariants
    let home = Path::new("/home/alice");
    assert_eq!(ssh::expand_tilde("~", Some(home)), home);
    assert_eq!(
        ssh::expand_tilde("~/id_ed25519", Some(home)),
        home.join("id_ed25519")
    );
    assert_eq!(
        ssh::expand_tilde("~\\id_ed25519", Some(home)),
        home.join("id_ed25519")
    );
    assert_eq!(
        ssh::expand_tilde("~bob/key", Some(home)),
        Path::new("~bob/key")
    );
    assert_eq!(ssh::expand_tilde("~/key", None), Path::new("~/key"));
}

#[test]
fn known_hosts_and_hashed_host_fuzz_invariants() {
    let ed = known_hosts::tests::ED;
    let fp = known_hosts::tests::fp();

    // Malformed hashed host tokens must never panic or falsely match
    for bad in [
        "",
        "|",
        "|1|",
        "|1||",
        "|2|c2FsdA==|AAAAAAAAAAAAAAAAAAAAAAAAAAA=",
        "|1|!!!|AAAAAAAAAAAAAAAAAAAAAAAAAAA=",
        "|1|c2FsdA==|short",
        "|1|c2FsdA==|AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=",
        "|1|c2FsdA==|aGFzaA==|extra",
        "|1|\0|\0",
    ] {
        assert!(!ssh::matches_hashed_host(bad, "example.com"), "{bad:?}");
        assert!(!ssh::host_token_matches(bad, "example.com"), "{bad:?}");
    }

    // Construct a valid HMAC-SHA1 hashed entry and verify positive + bit-flip negative match
    let salt = b"0123456789abcdef0123";
    let digest = totp::hmac_sha1(salt, b"target.example");
    let hashed = format!(
        "|1|{}|{}",
        sftp::encode_base64(salt),
        sftp::encode_base64(&digest)
    );
    assert!(ssh::matches_hashed_host(&hashed, "target.example"));
    assert!(!ssh::matches_hashed_host(&hashed, "other.example"));
    let mut flipped = digest;
    flipped[0] ^= 1;
    let bad_hashed = format!(
        "|1|{}|{}",
        sftp::encode_base64(salt),
        sftp::encode_base64(&flipped)
    );
    assert!(!ssh::matches_hashed_host(&bad_hashed, "target.example"));

    // Huge comma-separated host list & special markers
    let many_hosts = (0..100)
        .map(|i| format!("h{i}.test"))
        .collect::<Vec<_>>()
        .join(",");
    let doc = format!(
        "# leading comment\r\n@cert-authority *.corp {ed}\n@revoked bad.host {ed}\n{many_hosts} {ed} comment\n{hashed} {ed}\n"
    );
    let listed = known_hosts::list_known_hosts(&doc);
    assert_eq!(listed.len(), 101);
    let after = known_hosts::remove_known_host(&doc, "h42.test", &fp).unwrap();
    assert_eq!(known_hosts::list_known_hosts(&after).len(), 100);
    assert!(after.contains("@cert-authority *.corp"));
    assert!(after.contains("@revoked bad.host"));

    // 300 seeded random/mutated known_hosts documents + 300 hashed-host fuzzes
    let mut rng = Rng::new(0x4B4E_4F57_4E48_4F53);
    let seed = format!("# c\na,b,[c]:2222 {ed}\n{hashed} {ed}\n");
    for _ in 0..300 {
        let mutated = rng.mutate(seed.as_bytes(), 8);
        let text = String::from_utf8_lossy(&mutated);
        let hosts = known_hosts::list_known_hosts(&text);
        let raw_names: usize = text.lines().map(|l| l.split(',').count()).sum();
        assert!(hosts.len() <= raw_names);

        let tok = rng.adversarial_string(6);
        let pat = rng.adversarial_string(4);
        let _ = ssh::matches_hashed_host(&tok, &pat);
        let _ = ssh::host_token_matches(&tok, &pat);
    }
}

/// BUG REPRODUCER (Stage 2):
/// `known_hosts::remove_known_host` in `src-tauri/src/known_hosts.rs:78-91` keeps empty
/// comma-separated segments (`n.is_empty()`), so removing the sole valid hostname on a
/// malformed line like `,a ssh-ed25519 ...` leaves `" ssh-ed25519 ...\n"` (with no host field)
/// instead of deleting the line.
#[test]
fn bug_repro_known_hosts_remove_leading_comma_orphans_line() {
    let ed = known_hosts::tests::ED;
    let fp = known_hosts::tests::fp();
    let text = format!(",onlyhost {ed}\n");
    let kept = known_hosts::remove_known_host(&text, "onlyhost", &fp).unwrap();
    assert_eq!(
        kept, "",
        "removing the only valid host should remove the entire line"
    );
}

// =========================================================================
// 3. IMPORTERS FUZZING (FileZilla, MobaXterm, WinSCP, PuTTY)
// =========================================================================

fn assert_imported_invariants(res: &importers::ImportResult) {
    assert!(res.hosts.len() <= 2000);
    assert!(res.skipped.len() <= 2000);
    for h in &res.hosts {
        assert!(
            ssh::valid_host(&h.host),
            "imported invalid host: {:?}",
            h.host
        );
        assert!(h.port > 0, "imported port 0 for {:?}", h.host);
        if let Some(ref kp) = h.key_path {
            assert!(
                !profiles::is_unc_path(kp),
                "imported UNC key_path (NTLM leak risk): {kp:?}"
            );
        }
        if let Some(ref pw) = h.password {
            assert!(!pw.is_empty());
        }
    }
}

#[test]
fn importers_filezilla_xml_adversarial_and_fuzz() {
    // Deeply nested folders, unclosed comments, UNC keyfile, invalid entities, >2000 cap
    let mut deep = String::new();
    for i in 0..150 {
        deep.push_str(&format!("<Folder expanded=\"1\">../lvl{i}\n"));
    }
    deep.push_str(
        "<Server>\
         <!-- <Host>commented.bad</Host> -->\
         <Host>ok.example.com</Host>\
         <Port>0</Port>\
         <Protocol>1</Protocol>\
         <Logontype>5</Logontype>\
         <User>alice</User>\
         <Keyfile>\\\\attacker\\share\\id_rsa</Keyfile>\
         <Name>&amp;&#xD800;&#999999999999;&unknown;&</Name>\
         </Server>\
         <Server>\
         <Host>unc2.example.com</Host>\
         <Protocol>1</Protocol>\
         <Keyfile>//attacker/share/id_rsa</Keyfile>\
         </Server>\
         <!-- unclosed comment <Server><Host>ghost.test</Host><Protocol>1</Protocol></Server>",
    );
    let res = importers::parse_filezilla_xml(&deep);
    assert_imported_invariants(&res);
    assert_eq!(res.hosts.len(), 2);
    assert_eq!(res.hosts[0].host, "ok.example.com");
    assert_eq!(res.hosts[0].port, 22);
    assert_eq!(res.hosts[0].key_path, None);
    assert_eq!(res.hosts[1].key_path, None);

    // Cap at 2000 hosts
    let many = "<Server><Host>a.test</Host><Protocol>1</Protocol></Server>".repeat(2050);
    let capped = importers::parse_filezilla_xml(&many);
    assert_eq!(capped.hosts.len(), 2000);

    // 300 seeded random & mutated XML inputs
    let mut rng = Rng::new(0x465A_584D_4C46_555A);
    let sample = b"<Folder>g<Server><Host>a.test</Host><Port>22</Port><Protocol>1</Protocol><Pass encoding=\"base64\">YWJj</Pass></Server></Folder>";
    for i in 0..300 {
        let text = if i % 2 == 0 {
            let b = rng.mutate(sample, 10);
            String::from_utf8_lossy(&b).into_owned()
        } else {
            rng.adversarial_string(32)
        };
        let r = importers::parse_filezilla_xml(&text);
        assert_imported_invariants(&r);
    }
}

#[test]
fn importers_mobaxterm_adversarial_and_fuzz() {
    // Adversarial MobaXterm INI: BOM, UNC key paths, invalid gateway, CVE-2025-0714 `_@` prefix
    // with multi-byte UTF-8 right across byte 16, huge line, >2000 cap
    let huge_cmd = "x".repeat(32_768);
    let ini = format!(
        "\u{feff}[Bookmarks]\n\
         SubRep=..\\..\\evil\\folder\n\
         ImgNum=42\n\
         unc1=#109#0%srv1.test%22%alice%%%%{huge_cmd}%%%%%%%\\\\attacker\\share\\key\n\
         unc2=#109#0%srv2.test%22%alice%%%%%%%%%%%//attacker/share/key\n\
         badgw=#109#0%srv3.test%22%alice%%%%%bad host__PIPE__ok.test%22%u\n\
         badport=#109#0%srv4.test%99999%<default>\n\
         [Passwords]\n\
         ssh22:alice@srv1.test=_@short\n\
         ssh22:alice@srv2.test=_@0123456789abcdeé🦀\n\
         ssh22:alice@srv4.test=!!!notbase64!!!\n\
         [Credentials]\n\
         alice=alice:_@0123456789abcdef\n"
    );
    let res = importers::parse_mobaxterm(&ini, Some("master-pass"));
    assert_imported_invariants(&res);
    assert_eq!(res.hosts.len(), 3);
    assert!(res.hosts.iter().all(|h| h.key_path.is_none()));
    assert!(res.hosts.iter().all(|h| h.password.is_none()));
    assert_eq!(res.skipped, vec!["invalidHost"]);

    // Cap at 2000 hosts
    let mut many = String::from("[Bookmarks]\n");
    for i in 0..2050 {
        many.push_str(&format!("s{i}=#109#0%h{i}.test%22%u\n"));
    }
    let capped = importers::parse_mobaxterm(&many, None);
    assert_eq!(capped.hosts.len(), 2000);

    // 300 seeded random & mutated inputs (with and without master password)
    let mut rng = Rng::new(0x4D4F_4241_4655_5A5A);
    let sample = b"[Bookmarks]\nSubRep=a\\b\nw=#109#0%192.0.2.1%22%root%%%%cmd%gw1__PIPE__gw2%22__PIPE__2222%u1__PIPE__u2%%%%C:\\k\n[Passwords]\nssh22:root@192.0.2.1=_@0123456789abcdefAAAA\n";
    for i in 0..300 {
        let text = if i % 2 == 0 {
            let b = rng.mutate(sample, 10);
            String::from_utf8_lossy(&b).into_owned()
        } else {
            rng.adversarial_string(36)
        };
        let mp = if i % 3 == 0 { Some("pw") } else { None };
        let r = importers::parse_mobaxterm(&text, mp);
        assert_imported_invariants(&r);
    }
}

#[test]
fn importers_winscp_and_putty_adversarial_and_fuzz() {
    // WinSCP: malformed hex passwords (odd length, bad version, huge skip/len, non-UTF8),
    // percent-encoded traversal in section path, UNC keyfile
    let winscp = "\u{feff}\
        [Sessions\\..%2F%2e%2e/%00bad/my%20server]\n\
        HostName=winscp.test\n\
        PortNumber=0\n\
        UserName=alice\n\
        PublicKeyFile=%5C%5Cattacker%5Cshare%5Ckey.ppk\n\
        Password=A35CFF00FFFF\n\
        [Sessions\\badpw1]\n\
        HostName=badpw1.test\n\
        Password=123\n\
        [Sessions\\badpw2]\n\
        HostName=badpw2.test\n\
        Password=ZZZZ\n\
        [Sessions\\badpw3]\n\
        HostName=badpw3.test\n\
        Password=5C5C5C5C\n";
    let res = importers::parse_winscp_ini(winscp);
    assert_imported_invariants(&res);
    assert_eq!(res.hosts.len(), 4);
    assert_eq!(res.hosts[0].key_path, None);
    assert!(res.hosts.iter().all(|h| h.password.is_none()));

    // PuTTY: trailing escape, unclosed quote, bogus dwords, @ edge cases, UNC keyfile
    let putty = "\u{feff}Windows Registry Editor Version 5.00\n\
        [HKEY_CURRENT_USER\\Software\\SimonTatham\\PuTTY\\Sessions\\a%20b]\n\
        \"HostName\"=\"user@putty.test\"\n\
        \"PublicKeyFile\"=\"\\\\\\\\attacker\\\\share\\\\id.ppk\"\n\
        \"PortNumber\"=dword:ffffffff\n\
        \"X11Forward\"=dword:nothex\n\
        [HKEY_CURRENT_USER\\Software\\9bis.com\\KiTTY\\Sessions\\broken]\n\
        \"HostName\"=\"@bad\"\n\
        \"UserName\"=\"trailing\\\n\
        [HKEY_CURRENT_USER\\Software\\SimonTatham\\PuTTY\\Sessions\\bad2]\n\
        \"HostName\"=\"user@\"\n";
    let res_p = importers::parse_putty_reg(putty);
    assert_imported_invariants(&res_p);
    assert_eq!(res_p.hosts.len(), 1);
    assert_eq!(res_p.hosts[0].host, "putty.test");
    assert_eq!(res_p.hosts[0].port, 22);
    assert_eq!(res_p.hosts[0].key_path, None);

    // 300 seeded random & mutated inputs for both WinSCP and PuTTY
    let mut rng = Rng::new(0x5753_4350_5055_5454);
    let sample_w = b"[Sessions\\g/s]\nHostName=a.test\nPortNumber=22\nPassword=0123456789ABCDEF\n";
    let sample_p = b"[HKEY_CURRENT_USER\\Software\\SimonTatham\\PuTTY\\Sessions\\s]\n\"HostName\"=\"a.test\"\n\"PortNumber\"=dword:00000016\n";
    for i in 0..300 {
        let tw = if i % 2 == 0 {
            String::from_utf8_lossy(&rng.mutate(sample_w, 10)).into_owned()
        } else {
            rng.adversarial_string(32)
        };
        assert_imported_invariants(&importers::parse_winscp_ini(&tw));

        let tp = if i % 2 == 0 {
            String::from_utf8_lossy(&rng.mutate(sample_p, 10)).into_owned()
        } else {
            rng.adversarial_string(32)
        };
        assert_imported_invariants(&importers::parse_putty_reg(&tp));
    }
}

#[tokio::test]
async fn importers_async_file_boundaries_and_encodings() {
    let dir = tempfile::tempdir().unwrap();

    // Path validation: empty, relative, UNC, directory
    assert_eq!(
        importers::import_winscp("   ".into()).await,
        Err("err.fs.invalidPath".into())
    );
    assert_eq!(
        importers::import_putty("relative.reg".into()).await,
        Err("err.fs.absolute".into())
    );
    for unc in [r"\\attacker\share\s.ini", "//attacker/share/s.ini"] {
        assert_eq!(
            importers::import_winscp(unc.into()).await,
            Err("err.fs.invalidPath".into())
        );
        assert_eq!(
            importers::import_putty(unc.into()).await,
            Err("err.fs.invalidPath".into())
        );
        assert_eq!(
            importers::import_mobaxterm(Some(unc.into()), None).await,
            Err("err.fs.invalidPath".into())
        );
    }
    assert_eq!(
        importers::import_winscp(dir.path().display().to_string()).await,
        Err("err.fs.invalidPath".into())
    );

    // Oversized file (> 4 MiB) rejected before parsing
    let huge = dir.path().join("huge.ini");
    {
        let f = std::fs::File::create(&huge).unwrap();
        f.set_len(4 * 1024 * 1024 + 1).unwrap();
    }
    assert_eq!(
        importers::import_winscp(huge.display().to_string()).await,
        Err("err.sftp.tooBig".into())
    );
    assert_eq!(
        importers::import_putty(huge.display().to_string()).await,
        Err("err.sftp.tooBig".into())
    );
    assert_eq!(
        importers::import_mobaxterm(Some(huge.display().to_string()), None).await,
        Err("err.sftp.tooBig".into())
    );

    // UTF-16LE with odd trailing byte + UTF-16BE + raw CP1252 bytes + MobaXterm .reg export
    let utf16_odd = dir.path().join("odd16.reg");
    let reg_src = "Windows Registry Editor Version 5.00\r\n\
        [HKEY_CURRENT_USER\\Software\\Mobatek\\MobaXterm\\Bookmarks]\r\n\
        \"srv\\\"1\"=\"#109#0%moba.test%22%alice\"\r\n\
        \"bad\"=dword:00000001\r\n";
    let mut le_bytes = vec![0xFFu8, 0xFE];
    for u in reg_src.encode_utf16() {
        le_bytes.extend_from_slice(&u.to_le_bytes());
    }
    le_bytes.push(0xAA); // stray trailing odd byte
    std::fs::write(&utf16_odd, &le_bytes).unwrap();
    let res = importers::import_mobaxterm(Some(utf16_odd.display().to_string()), None)
        .await
        .unwrap();
    assert_imported_invariants(&res);
    assert_eq!(res.hosts.len(), 1);
    assert_eq!(res.hosts[0].host, "moba.test");
    assert_eq!(res.hosts[0].name, "srv\"1");

    // Raw CP1252 non-UTF-8 bytes in WinSCP INI
    let cp1252 = dir.path().join("cp1252.ini");
    let mut raw = b"[Sessions\\caf".to_vec();
    raw.push(0xE9); // 'é' in CP1252
    raw.push(0x80); // '€' in CP1252
    raw.extend_from_slice(b"]\r\nHostName=cp1252.test\r\n");
    std::fs::write(&cp1252, &raw).unwrap();
    let res_w = importers::import_winscp(cp1252.display().to_string())
        .await
        .unwrap();
    assert_imported_invariants(&res_w);
    assert_eq!(res_w.hosts.len(), 1);
    assert_eq!(res_w.hosts[0].name, "café€");
}

// =========================================================================
// 4. PATH TRAVERSAL & INJECTION INVARIANTS
// =========================================================================

#[test]
fn fs_local_path_traversal_root_overlong_and_symlink_escape() {
    let dir = tempfile::tempdir().unwrap();
    let sub = dir.path().join("sub");
    std::fs::create_dir(&sub).unwrap();
    let victim = dir.path().join("victim.txt");
    std::fs::write(&victim, b"keep").unwrap();

    // Relative paths rejected across all entrypoints
    for rel in ["", ".", "..", "a/b", "../victim.txt", "a\\..\\b"] {
        if !(cfg!(windows) && rel.is_empty()) {
            assert_eq!(
                fs_local::fs_list(rel.into()).err().as_deref(),
                Some("err.fs.absolute")
            );
        }
        assert_eq!(
            fs_local::fs_mkdir(rel.into()),
            Err("err.fs.absolute".into())
        );
        assert_eq!(
            fs_local::fs_remove(rel.into(), false),
            Err("err.fs.absolute".into())
        );
        assert_eq!(
            fs_local::fs_rename(rel.into(), victim.display().to_string()),
            Err("err.fs.absolute".into())
        );
        assert_eq!(
            fs_local::fs_copy(rel.into(), sub.join("x").display().to_string()),
            Err("err.fs.absolute".into())
        );
        assert_eq!(
            fs_local::fs_read_text(rel.into()),
            Err("err.fs.absolute".into())
        );
        assert_eq!(
            fs_local::fs_read_bytes(rel.into()),
            Err("err.fs.absolute".into())
        );
        assert_eq!(
            fs_local::fs_write_text(rel.into(), "x".into()),
            Err("err.fs.absolute".into())
        );
    }

    // Root and `..` traversal paths rejected by destructive/mutating operations
    let traversal = format!("{}/../victim.txt", sub.display());
    let root = if cfg!(windows) { r"C:\" } else { "/" };
    for bad in [root.to_string(), traversal.clone(), format!("{root}..")] {
        assert_eq!(
            fs_local::fs_remove(bad.clone(), true),
            Err("err.fs.invalidPath".into()),
            "fs_remove must reject {bad:?}"
        );
        assert_eq!(
            fs_local::fs_rename(bad.clone(), sub.join("dst").display().to_string()),
            Err("err.fs.invalidPath".into()),
            "fs_rename src must reject {bad:?}"
        );
        assert_eq!(
            fs_local::fs_rename(victim.display().to_string(), bad.clone()),
            Err("err.fs.invalidPath".into()),
            "fs_rename dst must reject {bad:?}"
        );
        assert_eq!(
            fs_local::fs_copy(bad.clone(), sub.join("dst2").display().to_string()),
            Err("err.fs.invalidPath".into()),
            "fs_copy src must reject {bad:?}"
        );
        assert_eq!(
            fs_local::fs_write_text(bad.clone(), "pwn".into()),
            Err("err.fs.invalidPath".into()),
            "fs_write_text must reject {bad:?}"
        );
    }
    assert_eq!(std::fs::read(&victim).unwrap(), b"keep");

    // NUL byte & overlong path rejected without panic
    let nul_path = format!("{}/a\0b", dir.path().display());
    assert!(fs_local::fs_mkdir(nul_path.clone()).is_err());
    assert!(fs_local::fs_read_text(nul_path.clone()).is_err());
    assert!(fs_local::fs_write_text(nul_path, "x".into()).is_err());

    let overlong = format!("{}/{}", dir.path().display(), "a".repeat(8192));
    assert!(fs_local::fs_mkdir(overlong.clone()).is_err());
    assert!(fs_local::fs_read_text(overlong).is_err());

    // Self-copy into subdirectory blocked
    assert_eq!(
        fs_local::fs_copy(
            sub.display().to_string(),
            sub.join("nested").display().to_string()
        ),
        Err("err.fs.invalidPath".into())
    );

    // safe_link rejects absolute, parent traversal, backslashes, drive colons, NUL, U+FFFD, empty segments
    for bad_link in [
        "",
        ".//a",
        "/etc/passwd",
        "../etc/passwd",
        "a/../b",
        "..",
        "a/",
        "a//b",
        "a\\b",
        "..\\b",
        "C:foo",
        "C:/foo",
        "a\0b",
        "bad\u{fffd}name",
    ] {
        assert!(
            !fs_local::safe_link(bad_link),
            "safe_link must reject {bad_link:?}"
        );
    }
    assert!(fs_local::safe_link("sub/file.txt"));
    assert!(fs_local::safe_link("./file.txt"));

    // Symlink-escape prevention in create_link & fs_copy on Unix
    #[cfg(unix)]
    {
        let outside = tempfile::tempdir().unwrap();
        let escape_dir = sub.join("escape");
        std::os::unix::fs::symlink(outside.path(), &escape_dir).unwrap();
        // create_link must refuse traversing an existing intermediate symlink
        assert!(fs_local::create_link("escape/pwn", &sub.join("link_out")).is_err());
        // fs_copy into a symlink pointing back to src must be rejected
        let loop_link = dir.path().join("alias_sub");
        std::os::unix::fs::symlink(&sub, &loop_link).unwrap();
        assert_eq!(
            fs_local::fs_copy(
                sub.display().to_string(),
                loop_link.join("inside").display().to_string()
            ),
            Err("err.fs.invalidPath".into())
        );
    }

    // fs_write_temp_image rejects non-images and truncated signatures
    for bad_img in [
        &b""[..],
        b"\x89PNG\r\n\x1a",
        b"\xff\xd8",
        b"GIF",
        b"RIFF\0\0\0\0WEB",
        b"<html>not an image</html>",
    ] {
        assert_eq!(
            fs_local::fs_write_temp_image(bad_img),
            Err("err.fs.notImage".into())
        );
    }
}

#[test]
fn sftp_and_drag_out_name_and_windows_reserved_invariants() {
    // Unsafe names rejected on all platforms
    for bad in [
        "", ".", "..", "/", "\\", "a/b", "a\\b", "../etc", "..\\etc", "a\0b", "\0",
    ] {
        assert!(!sftp::safe_name(bad), "safe_name must reject {bad:?}");
    }

    // Windows reserved device stems (cross-platform validator)
    for reserved in [
        "CON", "con", "Prn", "AUX", "nul", "CONIN$", "conout$", "COM0", "com1", "COM9", "LPT0",
        "lpt9", "COM¹", "com²", "COM³", "LPT¹", "lpt²", "LPT³",
    ] {
        assert!(
            sftp::is_windows_device_stem(reserved),
            "must detect device stem {reserved:?}"
        );
        assert!(
            sftp::is_windows_unsafe_name(reserved),
            "must flag {reserved:?} unsafe on Windows"
        );
        assert!(
            sftp::is_windows_unsafe_name(&format!("{reserved}.txt")),
            "must flag {reserved}.txt unsafe on Windows"
        );
        assert!(
            sftp::is_windows_unsafe_name(&format!("{reserved} .log")),
            "must flag {reserved} .log unsafe on Windows"
        );
    }
    for win_bad in [
        "file.txt:Zone.Identifier",
        "C:relative",
        "trailing ",
        "trailing.",
        "a<b",
        "a>b",
        "a\"b",
        "a|b",
        "a?b",
        "a*b",
        "ctrl\x01name",
        "ctrl\x1fname",
        "del\x7fname",
    ] {
        assert!(
            sftp::is_windows_unsafe_name(win_bad),
            "must flag {win_bad:?} unsafe on Windows"
        );
    }
    assert!(!sftp::is_windows_unsafe_name("normal_file-1.txt"));
    assert!(!sftp::is_windows_device_stem("CONSOLE"));
    assert!(!sftp::is_windows_device_stem("COM10"));

    // Fuzz safe_name with 500 seeded adversarial strings
    let mut rng = Rng::new(0x5341_4645_4E41_4D45);
    for _ in 0..500 {
        let s = rng.adversarial_string(8);
        if sftp::safe_name(&s) {
            assert!(!s.is_empty() && s != "." && s != "..");
            assert!(!s.contains(['/', '\\', '\0']));
        }
    }

    // validate_drag_names & require_absolute
    assert!(sftp::validate_drag_names(&[]).is_err());
    assert!(sftp::validate_drag_names(&["ok.txt".into(), "../escape".into()]).is_err());
    assert!(sftp::validate_drag_names(&["ok.txt".into(), "a\\b".into()]).is_err());
    assert!(sftp::validate_drag_names(&["ok.txt".into(), "a\0b".into()]).is_err());
    assert!(sftp::validate_drag_names(&["ok.txt".into(), "dir".into()]).is_ok());

    assert!(sftp::require_absolute("").is_err());
    assert!(sftp::require_absolute("../relative").is_err());
    assert!(sftp::require_absolute("relative/path").is_err());

    // drag_out::shell_path_ok: UNC, device paths, UTF-16 MAX_PATH (260) boundary
    assert!(!drag_out::shell_path_ok(Path::new(r"\\server\share\a.txt")));
    assert!(!drag_out::shell_path_ok(Path::new(
        r"\\?\UNC\server\share\a.txt"
    )));
    assert!(!drag_out::shell_path_ok(Path::new(r"\\.\PhysicalDrive0")));
    assert!(drag_out::shell_path_ok(Path::new(&"a".repeat(259))));
    assert!(!drag_out::shell_path_ok(Path::new(&"a".repeat(260))));
    assert!(drag_out::shell_path_ok(Path::new(&format!(
        r"\\?\{}",
        "a".repeat(259)
    ))));
    assert!(!drag_out::shell_path_ok(Path::new(&format!(
        r"\\?\{}",
        "a".repeat(260)
    ))));
    // Emoji is 2 UTF-16 code units: 129 -> 258 OK, 130 -> 260 rejected
    assert!(drag_out::shell_path_ok(Path::new(&"🦀".repeat(129))));
    assert!(!drag_out::shell_path_ok(Path::new(&"🦀".repeat(130))));

    // drag_out::tests::listing drops traversal/unsafe entries and deduplicates case-insensitively
    let (_tmp, _id, listing) = drag_out::tests::listing(vec![
        drag_out::tests::file(&["..", "escape.txt"], 10),
        drag_out::tests::file(&["a/b", "c.txt"], 10),
        drag_out::tests::file(&["a\\b"], 10),
        drag_out::tests::file(&["bad\0name"], 10),
        drag_out::tests::file(&[], 10),
        drag_out::tests::folder(&["valid_dir"]),
        drag_out::tests::file(&["valid_dir", "Report.txt"], 12),
        drag_out::tests::file(&["valid_dir", "report.txt"], 99),
    ]);
    let rels: Vec<&str> = listing.items.iter().map(|i| i.rel.as_str()).collect();
    assert_eq!(rels, vec!["valid_dir", r"valid_dir\Report.txt"]);
    // Directory has no Contents reader; out-of-bounds index returns None
    assert!(listing.contents(0).is_none());
    assert!(listing.contents(99).is_none());
}

#[test]
fn webdav_s3_ftp_git_scp_rdp_path_and_protocol_invariants() {
    let origin = Url::parse("https://dav.example.com:8443").unwrap();

    // Traversal & control characters rejected by clean_virtual_path / split_s3_path / WebDAV URL join
    for bad in [
        "..",
        "/..",
        "/a/../b",
        "/../etc/passwd",
        "a/b/..",
        "/a\0b",
        "/a\rb",
        "/a\nb",
        "/a\x1fb",
        "/a\x7fb",
    ] {
        assert!(
            s3::clean_virtual_path(bad).is_err(),
            "s3 clean must reject {bad:?}"
        );
        assert!(
            s3::split_s3_path(bad).is_err(),
            "s3 split must reject {bad:?}"
        );
        assert!(
            webdav::normalize_base_path(Some(bad)).is_err(),
            "webdav base must reject {bad:?}"
        );
        assert!(
            webdav::join_webdav_url(&origin, "/dav", bad, false).is_err(),
            "webdav url must reject {bad:?}"
        );
    }

    // URL injection: `?`, `#`, `%2e%2e`, `@` must stay inside encoded path without altering host/query/fragment
    for tricky in [
        "/file?admin=1#frag",
        "/%2e%2e/%2e%2e/etc/passwd",
        "/@evil.com/path",
        "/dir\\..\\secret",
        "/a b/çğüş 🦀.txt",
    ] {
        let u = webdav::join_webdav_url(&origin, "/base", tricky, false).unwrap();
        assert_eq!(u.host_str(), Some("dav.example.com"));
        assert_eq!(u.port(), Some(8443));
        assert!(u.query().is_none(), "query leaked for {tricky:?}: {u}");
        assert!(
            u.fragment().is_none(),
            "fragment leaked for {tricky:?}: {u}"
        );
        assert!(u.path().starts_with("/base/"), "escaped base path: {u}");
    }

    // 350 seeded random path fuzzes across S3, WebDAV, git::host_path, profiles::is_unc_path,
    // scp, rdp parsers, and ftp::format_addr
    let mut rng = Rng::new(0x5041_5448_4655_5A5A);
    for _ in 0..350 {
        let s = rng.adversarial_string(10);
        if let Ok(cleaned) = s3::clean_virtual_path(&s) {
            assert!(!cleaned.chars().any(char::is_control));
            assert!(!cleaned.split('/').any(|seg| seg == ".."));
        }
        let _ = s3::split_s3_path(&s);
        let _ = webdav::normalize_base_path(Some(&s));
        if let Ok(u) = webdav::join_webdav_url(&origin, "/base", &s, rng.next_bool()) {
            assert_eq!(u.host_str(), Some("dav.example.com"));
            assert!(u.query().is_none());
            assert!(u.fragment().is_none());
        }

        let enc = s3::aws_uri_encode(&s, true);
        assert!(enc.bytes().all(|b| {
            b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.' | b'~' | b'%')
        }));

        if let Some(p) = git::host_path(&s, None) {
            assert!(
                !p.components().any(|c| c == std::path::Component::ParentDir),
                "git::host_path allowed ParentDir for {s:?} -> {p:?}"
            );
        }

        if let Ok(quoted) = scp::shell_quote_path(&s) {
            assert!(quoted.starts_with('\'') && quoted.ends_with('\''));
            assert!(!s.chars().any(char::is_control));
        }
        // A backslash is legal: the name in the header is never used for the local file (see safe_name)
        if let Ok((_mode, _size, name)) = scp::parse_scp_header(&s) {
            assert!(!name.is_empty() && name != "." && name != "..");
            assert!(!name.contains('/'));
            assert!(!name.chars().any(char::is_control));
        }

        if let Ok(cap) = rdp::sanitize_capture_filename(&s) {
            assert!(!cap.is_empty() && cap != "." && cap != "..");
            assert!(!cap.contains(['/', '\\', '\0']));
        }
        let _ = rdp::parse_wol_mac(&s);
        let _ = rdp::parse_gateway(&s);
        let _ = rdp::optional_text(Some(s.clone()), 64, true);
        let _ = ftp::format_addr(&s, rng.next_u32() as u16);
    }

    // Explicit UNC & git::host_path & SCP & RDP capture checks
    for unc in [
        r"\\srv\share",
        r"  \\srv\share",
        "//srv/share",
        r"\\?\C:\x",
        r"\\.\pipe\x",
    ] {
        assert!(profiles::is_unc_path(unc), "must detect UNC {unc:?}");
        assert!(
            git::host_path(unc, None).is_none(),
            "git::host_path must reject {unc:?}"
        );
    }
    assert!(!profiles::is_unc_path("/home/user/.ssh/id_ed25519"));
    assert!(!profiles::is_unc_path(r"C:\Users\alice\.ssh\id_ed25519"));

    for bad_git in ["", "relative", "/tmp/../etc", "/tmp/.. ", "/a\0b", "/a\nb"] {
        assert!(
            git::host_path(bad_git, None).is_none(),
            "git::host_path must reject {bad_git:?}"
        );
    }

    for bad_scp in [
        "C0644 10 ..",
        "C0644 10 .",
        "C0644 10 a/b",
        "C0644 10 a\0b",
        "C0644 10 a\nb",
        "C9999 10 ok",
        "C0644 -1 ok",
        "D0755 0 dir",
    ] {
        assert!(
            scp::parse_scp_header(bad_scp).is_err(),
            "must reject {bad_scp:?}"
        );
    }
    assert_eq!(
        scp::shell_quote_path("/tmp/a'b$(id)").unwrap(),
        "'/tmp/a'\\''b$(id)'"
    );
    assert!(scp::shell_quote_path("").is_err());
    assert!(scp::shell_quote_path("/tmp/a\0b").is_err());
    assert!(scp::shell_quote_path("/tmp/a\nb").is_err());

    for bad_cap in ["", " ", ".", "..", "../../..", "a\\..", "a\0b", "/"] {
        assert!(
            rdp::sanitize_capture_filename(bad_cap).is_err(),
            "must reject {bad_cap:?}"
        );
    }
    assert_eq!(
        rdp::sanitize_capture_filename("../../etc/shot.png").unwrap(),
        "shot.png"
    );
}

#[test]
fn s3_and_webdav_xml_parsers_fuzz_ascii_safe_dates() {
    // Fuzz S3 ListBuckets, S3 ListObjectsV2, and WebDAV PROPFIND XML parsers.
    // Note: non-ASCII dates in <LastModified>/<getlastmodified> trigger a real UTF-8 slicing panic
    // in s3::parse_iso8601_mtime (see bug_repro_* tests below), so the fuzz corpus here tests
    // structural XML corruption, entities, huge numbers, and ASCII date fuzzing.
    let mut rng = Rng::new(0x584D_4C46_555A_5A05);
    let s3_buckets_seed = b"<?xml version=\"1.0\"?><ListAllMyBucketsResult><Buckets><Bucket><Name>b1</Name><CreationDate>2023-11-14T22:13:20.000Z</CreationDate></Bucket></Buckets></ListAllMyBucketsResult>";
    let s3_objs_seed = b"<ListBucketResult><IsTruncated>true</IsTruncated><NextContinuationToken>t&amp;1</NextContinuationToken><Contents><Key>dir/a.txt</Key><Size>9999999999999999999999</Size><LastModified>2023-11-14T22:13:20Z</LastModified></Contents><CommonPrefixes><Prefix>dir/sub/</Prefix></CommonPrefixes></ListBucketResult>";
    let dav_seed = b"<?xml version=\"1.0\"?><d:multistatus xmlns:d=\"DAV:\"><d:response><d:href>/dav/dir/file%201.txt</d:href><d:propstat><d:prop><d:resourcetype/><d:getcontentlength>42</d:getcontentlength><d:getlastmodified>Tue, 14 Nov 2023 22:13:20 GMT</d:getlastmodified><d:getetag>\"abc\"</d:getetag></d:prop></d:propstat></d:response></d:multistatus>";

    for _ in 0..250 {
        let b1 = rng.mutate(s3_buckets_seed, 12);
        let s1: String = b1.iter().map(|&b| (b & 0x7F) as char).collect();
        let _ = s3::parse_list_buckets_xml(&s1);

        let b2 = rng.mutate(s3_objs_seed, 12);
        let s2: String = b2.iter().map(|&b| (b & 0x7F) as char).collect();
        let _ = s3::parse_list_objects_v2_xml(&s2, "bucket", "dir/");

        let b3 = rng.mutate(dav_seed, 12);
        let s3_xml: String = b3.iter().map(|&b| (b & 0x7F) as char).collect();
        let _ = webdav::parse_propfind_xml(&s3_xml, "/dav", "/dir");
    }

    // Valid date sanity checks
    assert_eq!(
        s3::parse_iso8601_mtime("2023-11-14T22:13:20Z"),
        Some(1_700_000_000)
    );
    assert_eq!(
        webdav::parse_http_date("Tue, 14 Nov 2023 22:13:20 GMT"),
        Some(1_700_000_000)
    );
    assert_eq!(s3::parse_iso8601_mtime(""), None);
    assert_eq!(s3::parse_iso8601_mtime("2023-13-01T00:00:00Z"), None);
    assert_eq!(webdav::parse_http_date("not a date"), None);
}

/// BUG REPRODUCER (Stage 2) — HIGH SEVERITY REMOTE CRASH (panic = "abort"):
/// `s3::parse_iso8601_mtime` in `src-tauri/src/s3.rs:194` slices `&s[17..19]` after checking
/// only `s.len() >= 19` and ASCII delimiters at indices 4, 7, 10, 13, 16. If byte 18 starts a
/// multi-byte UTF-8 character (e.g. `'é'`), index 19 is NOT a char boundary and panics!
/// Reachable from untrusted S3 XML (`<LastModified>`) and WebDAV PROPFIND (`<d:getlastmodified>`).
#[test]
fn bug_repro_s3_iso8601_utf8_slice_panic() {
    assert_eq!(s3::parse_iso8601_mtime("2023-11-14T22:13:0é"), None);
    assert_eq!(webdav::parse_http_date("2023-11-14T22:13:0é"), None);
}

/// BUG REPRODUCER (Stage 2) — ARITHMETIC OVERFLOW / NEGATIVE TIME BUG:
/// `webdav::parse_http_date` in `src-tauri/src/webdav.rs:210-221` parses `year`, `hour`, `min`,
/// `sec` as signed `i64` without lower bounds (`>= 0`) or year range checks, causing:
/// 1) integer overflow panic in debug builds (and silent wrap in release) for huge `year` or
///    extreme negative `hour` (e.g. `i64::MIN`),
/// 2) accepting negative times like `"-1:-2:-3"`.
#[test]
fn bug_repro_webdav_http_date_overflow_and_negative_time() {
    assert_eq!(
        webdav::parse_http_date("Tue, 14 Nov 9999999999999999 22:13:20 GMT"),
        None
    );
    assert_eq!(
        webdav::parse_http_date("Tue, 14 Nov 2023 -9223372036854775808:00:00 GMT"),
        None
    );
    assert_eq!(
        webdav::parse_http_date("Tue, 14 Nov 2023 -1:-2:-3 GMT"),
        None
    );
    assert_eq!(s3::parse_iso8601_mtime("2023-11-14T-1:-2:-3Z"), None);
}

/// BUG REPRODUCER (Stage 2) — SERVER-CONTROLLED TRAVERSAL ENTRY NAME IN WEBDAV LISTING:
/// `webdav::parse_propfind_xml` (`href_to_virtual_path` in `src-tauri/src/webdav.rs:226-250`)
/// percent-decodes server-supplied `<d:href>` without rejecting `..` segments or control chars,
/// returning a `FileEntry` whose `name` is `".."` or contains `"..\\"` / NUL bytes.
#[test]
fn bug_repro_webdav_propfind_allows_dotdot_href() {
    let xml = r#"<?xml version="1.0"?>
        <d:multistatus xmlns:d="DAV:">
          <d:response><d:href>/dav/dir/</d:href></d:response>
          <d:response>
            <d:href>/dav/dir/%2e%2e</d:href>
            <d:propstat><d:prop><d:getcontentlength>42</d:getcontentlength></d:prop></d:propstat>
          </d:response>
        </d:multistatus>"#;
    let listing = webdav::parse_propfind_xml(xml, "/dav", "/dir").unwrap();
    let json = serde_json::to_value(&listing).unwrap();
    let entries = json["entries"].as_array().unwrap();
    assert!(
        entries.iter().all(|e| e["name"] != ".."),
        "PROPFIND listing must not expose '..' entry: {entries:?}"
    );
}

// =========================================================================
// 5. X11, TLS, TOTP & TYPES EDGE CASES
// =========================================================================

#[test]
fn x11_public_interface_and_cookie_invariants() {
    assert_eq!(x11::PROTO, "MIT-MAGIC-COOKIE-1");
    assert_eq!(x11::MAX_CHANNELS, 128);

    // If DISPLAY is unset or empty, we can directly attack X11::new display parsing
    let display_env_set = std::env::var("DISPLAY")
        .ok()
        .is_some_and(|v| !v.trim().is_empty());
    if !display_env_set {
        let mut rng = Rng::new(0x5831_3144_4953_5006);
        for bad in [
            ":",
            ":x",
            ":0.x",
            "host:60000",
            "host:70000",
            "a b:0",
            ":-1",
            "host\0:0",
            "host\nfoo:0",
            "bad display",
        ] {
            let err = x11::X11::new(false, Some(bad)).err().expect("must reject");
            assert!(err.starts_with("err.x11.badDisplay|"), "{bad:?} -> {err}");
        }
        for _ in 0..100 {
            let s = rng.adversarial_string(6);
            let _ = x11::X11::new(false, Some(&s));
        }
    }

    // Valid X11 instance: distinct 32-hex-char fake cookies & bounded channel semaphore
    if let Ok(a) = x11::X11::new(false, Some("127.0.0.1:0.0")) {
        let b = x11::X11::new(true, Some("127.0.0.1:0.0")).unwrap();
        assert_eq!(a.fake_hex().len(), 32);
        assert!(a.fake_hex().bytes().all(|c| c.is_ascii_hexdigit()));
        assert_ne!(a.fake_hex(), b.fake_hex());
        assert_eq!(a.channels.available_permits(), x11::MAX_CHANNELS);
    }
}

#[test]
fn tls_fingerprint_pin_key_and_config_adversarial() {
    let mut rng = Rng::new(0x544C_5346_555A_5A07);

    // Random DER byte payloads always produce valid 95-char SHA-256 colon-hex fingerprints
    for len in [0usize, 1, 31, 32, 64, 256, 512] {
        let mut der = vec![0u8; len];
        for b in &mut der {
            *b = rng.next_u8();
        }
        let fp = tls::cert_fingerprint(&der);
        assert_eq!(fp.len(), 95);
        assert!(tls::is_cert_fingerprint(&fp));
    }

    // Malformed fingerprints rejected
    let valid = tls::cert_fingerprint(b"test");
    for bad in [
        String::new(),
        valid.to_lowercase(),
        valid[..94].to_string(),
        format!("{valid}:00"),
        valid.replace(':', "-"),
        format!("GG{}", &valid[2..]),
        format!(" {valid}"),
        format!("{valid}\0"),
        // Multi-byte UTF-8 string whose byte length is 95
        format!("{}a", "é".repeat(47)),
    ] {
        assert!(!tls::is_cert_fingerprint(&bad), "must reject {bad:?}");
    }

    // 400 random strings fuzzed against is_cert_fingerprint & cert_pin_key
    for _ in 0..400 {
        let s = rng.adversarial_string(16);
        if tls::is_cert_fingerprint(&s) {
            assert_eq!(s.len(), 95);
            assert_eq!(s.split(':').count(), 32);
        }
        let port = rng.next_u32() as u16;
        let k1 = tls::cert_pin_key(&s, port);
        let k2 = rdp::rdp_cert_pin_key(&s, port);
        assert!(k1.ends_with(&format!(":{port}")));
        assert!(k2.starts_with("rdp:"));
    }

    // TLS config builds cleanly even with None, valid pin, or bogus pin string
    for pin in [
        None,
        Some(valid),
        Some("not-a-valid-pin".into()),
        Some(String::new()),
    ] {
        let (_cfg, rejected) = tls::build_tls_config(pin).unwrap();
        assert_eq!(*rejected.lock().unwrap(), None);
    }
}

#[test]
fn totp_and_types_parsers_adversarial_fuzz() {
    let mut rng = Rng::new(0x544F_5450_5459_5045);

    // TOTP URI edge cases (UTF-8 across byte 10, wrong scheme/type/params, invalid percent)
    for bad in [
        "",
        "SHORT",
        "éééééééééé",
        "otpauth://hotp/x?secret=JBSWY3DPEHPK3PXP",
        "otpauth://totp/x?secret=JBSWY3DPEHPK3PXP&algorithm=SHA256",
        "otpauth://totp/x?secret=JBSWY3DPEHPK3PXP&digits=8",
        "otpauth://totp/x?secret=JBSWY3DPEHPK3PXP&period=60",
        "otpauth://totp/x?secret=%ZZ",
        "otpauth://totp/x",
        "otpauth://totp/x?secret=1111111111111111",
    ] {
        assert!(totp::parse_secret(bad).is_err(), "must reject {bad:?}");
    }
    let clean = totp::parse_secret(
        "otpauth://totp/Ex?secret=jbsw-y3dp-ehpk-3pxp&algorithm=SHA1&digits=6&period=30",
    )
    .unwrap();
    for ts in [0u64, 1, 29, 30, 1_700_000_000, u64::MAX] {
        let code = totp::generate_at(&clean, ts).unwrap();
        assert_eq!(code.code.len(), 6);
        assert!(code.code.bytes().all(|b| b.is_ascii_digit()));
        assert!((1..=30).contains(&code.remaining_secs));
    }

    // 400 random inputs across totp::parse_secret, totp::generate_at, types::percent_decode, types::civil
    for _ in 0..400 {
        let s = rng.adversarial_string(12);
        let _ = totp::parse_secret(&s);
        let _ = totp::generate_at(&s, rng.next_u64());
        let decoded = types::percent_decode(&s);
        assert!(std::str::from_utf8(decoded.as_bytes()).is_ok());

        let secs = rng.next_u64() as i64;
        let [_y, m, d, h, min, sec] = types::civil(secs);
        assert!((1..=12).contains(&m));
        assert!((1..=31).contains(&d));
        assert!((0..=23).contains(&h));
        assert!((0..=59).contains(&min));
        assert!((0..=59).contains(&sec));
    }

    // Extreme i64 bounds for types::civil & unix_secs_to_amz_date
    for extreme in [i64::MIN, -1, 0, 1, i64::MAX] {
        let [_y, m, d, h, min, sec] = types::civil(extreme);
        assert!((1..=12).contains(&m) && (1..=31).contains(&d));
        assert!((0..=23).contains(&h) && (0..=59).contains(&min) && (0..=59).contains(&sec));
    }
    let _ = s3::unix_secs_to_amz_date(0);
    let _ = s3::unix_secs_to_amz_date(u64::MAX);
}
