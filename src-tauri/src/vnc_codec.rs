//! RFB encodings on top of Raw/CopyRect/Zlib: ZRLE, Tight (JPEG tiles are decoded by the WebView)
//! and the Extended Clipboard pseudo-encoding (UTF-8 text). Pixel format is the session's
//! 32bpp depth-24 little-endian RGBA, so a compact pixel (CPIXEL/TPIXEL) is 3 bytes: R, G, B.

use std::io::{self, Read, Write};

use flate2::read::ZlibDecoder;
use flate2::write::ZlibEncoder;
use flate2::{Compression, Decompress, FlushDecompress, Status};
use tokio::io::{AsyncRead, AsyncReadExt};

use crate::vnc::{MAX_CUT_TEXT_LEN, MAX_FRAME_BYTES, RECT_HEADER_LEN, new_rect_frame};

pub(crate) const ENC_TIGHT: i32 = 7;
pub(crate) const ENC_ZRLE: i32 = 16;
pub(crate) const ENC_EXT_CLIPBOARD: i32 = 0xC0A1_E5CE_u32 as i32;
/// Tight compression level 0..9 is sent as `ENC_COMPRESS_LEVEL_0 + level`.
pub(crate) const ENC_COMPRESS_LEVEL_0: i32 = -256;
/// Tight JPEG quality 0..9 is sent as `ENC_JPEG_QUALITY_0 + quality`; without it the server never sends JPEG.
pub(crate) const ENC_JPEG_QUALITY_0: i32 = -32;
/// `[8u8, x: u16le, y: u16le, w: u16le, h: u16le, ...JPEG]`, decoded by the WebView.
pub(crate) const OP_JPEG: u8 = 8;

fn invalid(msg: &'static str) -> io::Error {
    io::Error::new(io::ErrorKind::InvalidData, msg)
}

fn rect_pixels(w: u16, h: u16) -> io::Result<usize> {
    let n = usize::from(w) * usize::from(h);
    if n * 4 > MAX_FRAME_BYTES {
        return Err(invalid("rect exceeds maximum frame size"));
    }
    Ok(n)
}

struct Cursor<'a> {
    data: &'a [u8],
    pos: usize,
}

impl<'a> Cursor<'a> {
    fn new(data: &'a [u8]) -> Self {
        Self { data, pos: 0 }
    }

    fn take(&mut self, n: usize) -> io::Result<&'a [u8]> {
        let end = self
            .pos
            .checked_add(n)
            .filter(|&e| e <= self.data.len())
            .ok_or_else(|| invalid("truncated rect data"))?;
        let out = &self.data[self.pos..end];
        self.pos = end;
        Ok(out)
    }

    fn u8(&mut self) -> io::Result<u8> {
        Ok(self.take(1)?[0])
    }

    fn pixel(&mut self) -> io::Result<[u8; 4]> {
        let p = self.take(3)?;
        Ok([p[0], p[1], p[2], 0xFF])
    }

    fn palette(&mut self, size: usize) -> io::Result<Vec<[u8; 4]>> {
        (0..size).map(|_| self.pixel()).collect()
    }

    /// ZRLE run length: bytes summed while they are 255, plus one.
    fn run_len(&mut self, max: usize) -> io::Result<usize> {
        let mut len = 1usize;
        loop {
            let b = self.u8()?;
            len += usize::from(b);
            if len > max {
                return Err(invalid("ZRLE run exceeds tile"));
            }
            if b != 255 {
                return Ok(len);
            }
        }
    }
}

/// Inflates everything `compressed` holds from a session-long stream, at most `limit` bytes.
fn inflate_all(dec: &mut Decompress, compressed: &[u8], limit: usize) -> io::Result<Vec<u8>> {
    // One byte past the limit tells "exactly at the limit" apart from "more than the limit".
    let cap = limit + 1;
    let mut out: Vec<u8> = Vec::with_capacity(compressed.len().saturating_mul(4).clamp(1, cap));
    let start_in = dec.total_in();
    loop {
        if out.len() == out.capacity() {
            if out.len() >= cap {
                return Err(invalid("zlib data exceeds limit"));
            }
            out.reserve_exact(out.len().max(64 * 1024).min(cap - out.len()));
        }
        let consumed = (dec.total_in() - start_in) as usize;
        let before = (dec.total_in(), dec.total_out());
        let status = dec
            .decompress_vec(&compressed[consumed..], &mut out, FlushDecompress::Sync)
            .map_err(|e| io::Error::new(io::ErrorKind::InvalidData, e))?;
        let all_in = (dec.total_in() - start_in) as usize >= compressed.len();
        let room = out.len() < out.capacity();
        if status == Status::StreamEnd || (all_in && room) {
            break;
        }
        if (dec.total_in(), dec.total_out()) == before && room {
            break;
        }
    }
    if out.len() > limit {
        return Err(invalid("zlib data exceeds limit"));
    }
    Ok(out)
}

// ---------- ZRLE (RFC 6143 §7.7.6) ----------

const TILE: usize = 64;

/// Decodes ZRLE tiles into `out` (RGBA, `w * h * 4` bytes).
pub(crate) fn decode_zrle(data: &[u8], w: usize, h: usize, out: &mut [u8]) -> io::Result<()> {
    let mut c = Cursor::new(data);
    let stride = w * 4;
    let mut tile = [[0u8; 4]; TILE * TILE];
    for ty in (0..h).step_by(TILE) {
        let th = TILE.min(h - ty);
        for tx in (0..w).step_by(TILE) {
            let tw = TILE.min(w - tx);
            let n = tw * th;
            let tile = &mut tile[..n];
            match c.u8()? {
                0 => {
                    for (out, p) in tile.iter_mut().zip(c.take(n * 3)?.as_chunks::<3>().0) {
                        *out = [p[0], p[1], p[2], 0xFF];
                    }
                }
                1 => tile.fill(c.pixel()?),
                sub @ 2..=16 => {
                    let pal = c.palette(usize::from(sub))?;
                    let bits = match sub {
                        2 => 1,
                        3..=4 => 2,
                        _ => 4,
                    };
                    let per_byte = 8 / bits;
                    for row in tile.chunks_exact_mut(tw) {
                        let packed = c.take(tw.div_ceil(per_byte))?;
                        for (pixels, byte) in row.chunks_mut(per_byte).zip(packed) {
                            let mut byte = *byte;
                            for out in pixels {
                                *out = *pal
                                    .get(usize::from(byte >> (8 - bits)))
                                    .ok_or_else(|| invalid("ZRLE palette index"))?;
                                byte <<= bits;
                            }
                        }
                    }
                }
                128 => {
                    let mut i = 0;
                    while i < n {
                        let px = c.pixel()?;
                        let run = c.run_len(n - i)?;
                        tile[i..i + run].fill(px);
                        i += run;
                    }
                }
                sub @ 130..=255 => {
                    let pal = c.palette(usize::from(sub - 128))?;
                    let mut i = 0;
                    while i < n {
                        let b = c.u8()?;
                        let px = *pal
                            .get(usize::from(b & 0x7F))
                            .ok_or_else(|| invalid("ZRLE palette index"))?;
                        let run = if b & 0x80 != 0 { c.run_len(n - i)? } else { 1 };
                        tile[i..i + run].fill(px);
                        i += run;
                    }
                }
                _ => return Err(invalid("invalid ZRLE subencoding")),
            }
            for (y, row) in tile.chunks_exact(tw).enumerate() {
                let o = (ty + y) * stride + tx * 4;
                out[o..o + tw * 4].copy_from_slice(row.as_flattened());
            }
        }
    }
    Ok(())
}

pub(crate) async fn read_zrle<R: AsyncRead + Unpin>(
    reader: &mut R,
    dec: &mut Decompress,
    (x, y, w, h): (u16, u16, u16, u16),
) -> io::Result<Vec<u8>> {
    let n = rect_pixels(w, h)?;
    let zlen = reader.read_u32().await? as usize;
    if zlen > MAX_FRAME_BYTES {
        return Err(invalid("ZRLE payload exceeds limit"));
    }
    let mut compressed = vec![0u8; zlen];
    reader.read_exact(&mut compressed).await?;
    // Worst case is plain RLE with one-pixel runs: 4 bytes a pixel, plus one subencoding byte a tile.
    let tiles = usize::from(w).div_ceil(TILE) * usize::from(h).div_ceil(TILE);
    let data = inflate_all(dec, &compressed, n * 4 + tiles * (1 + 127 * 3) + 64)?;
    let mut frame = new_rect_frame(x, y, w, h, n * 4);
    decode_zrle(
        &data,
        usize::from(w),
        usize::from(h),
        &mut frame[RECT_HEADER_LEN..],
    )?;
    Ok(frame)
}

// ---------- Tight ----------

/// The four zlib streams a Tight session keeps between rects.
pub(crate) struct TightStreams([Decompress; 4]);

impl Default for TightStreams {
    fn default() -> Self {
        Self(std::array::from_fn(|_| Decompress::new(true)))
    }
}

impl TightStreams {
    /// The low bits of a rect's control byte name the streams that start over.
    fn reset(&mut self, ctl: u8) {
        for (i, dec) in self.0.iter_mut().enumerate() {
            if ctl & (1 << i) != 0 {
                *dec = Decompress::new(true);
            }
        }
    }
}

/// Tight "compact length": 1 to 3 bytes, 7 bits each, low bits first.
async fn compact_len<R: AsyncRead + Unpin>(reader: &mut R) -> io::Result<usize> {
    let b0 = reader.read_u8().await?;
    let mut len = usize::from(b0 & 0x7F);
    if b0 & 0x80 != 0 {
        let b1 = reader.read_u8().await?;
        len |= usize::from(b1 & 0x7F) << 7;
        if b1 & 0x80 != 0 {
            len |= usize::from(reader.read_u8().await?) << 14;
        }
    }
    if len > MAX_FRAME_BYTES {
        return Err(invalid("Tight payload exceeds limit"));
    }
    Ok(len)
}

/// Filtered Tight data: sent as is below 12 bytes, otherwise as a zlib block of `compact_len` bytes.
async fn tight_data<R: AsyncRead + Unpin>(
    reader: &mut R,
    dec: &mut Decompress,
    raw_len: usize,
) -> io::Result<Vec<u8>> {
    let mut out = vec![0u8; raw_len];
    if raw_len < 12 {
        reader.read_exact(&mut out).await?;
    } else {
        let mut compressed = vec![0u8; compact_len(reader).await?];
        reader.read_exact(&mut compressed).await?;
        crate::vnc::decompress_zlib_rect(dec, &compressed, &mut out)?;
    }
    Ok(out)
}

/// Rebuilds the gradient filter: each component is predicted as `left + up - up_left`, clamped.
pub(crate) fn ungradient(data: &[u8], w: usize, h: usize, out: &mut [u8]) {
    if w == 0 || h == 0 {
        return;
    }
    let row_out = w * 4;
    let row_in = w * 3;
    // First row (y = 0): up = 0, up_left = 0.
    {
        let dst = &mut out[..row_out];
        let src = &data[..row_in];
        dst[0] = src[0];
        dst[1] = src[1];
        dst[2] = src[2];
        dst[3] = 0xFF;
        for x in 1..w {
            let o = x * 4;
            let s = x * 3;
            dst[o] = dst[o - 4].wrapping_add(src[s]);
            dst[o + 1] = dst[o - 3].wrapping_add(src[s + 1]);
            dst[o + 2] = dst[o - 2].wrapping_add(src[s + 2]);
            dst[o + 3] = 0xFF;
        }
    }
    // Remaining rows (y = 1..h): hoist x = 0 out of the hot inner loop.
    for y in 1..h {
        let (prev_rows, rest) = out.split_at_mut(y * row_out);
        let prev = &prev_rows[(y - 1) * row_out..];
        let dst = &mut rest[..row_out];
        let src = &data[y * row_in..(y + 1) * row_in];

        // First pixel (x = 0): left = 0, up_left = 0.
        dst[0] = prev[0].wrapping_add(src[0]);
        dst[1] = prev[1].wrapping_add(src[1]);
        dst[2] = prev[2].wrapping_add(src[2]);
        dst[3] = 0xFF;

        for x in 1..w {
            let o = x * 4;
            let s = x * 3;
            let p0 = (i32::from(dst[o - 4]) + i32::from(prev[o]) - i32::from(prev[o - 4]))
                .clamp(0, 255) as u8;
            let p1 = (i32::from(dst[o - 3]) + i32::from(prev[o + 1]) - i32::from(prev[o - 3]))
                .clamp(0, 255) as u8;
            let p2 = (i32::from(dst[o - 2]) + i32::from(prev[o + 2]) - i32::from(prev[o - 2]))
                .clamp(0, 255) as u8;
            dst[o] = p0.wrapping_add(src[s]);
            dst[o + 1] = p1.wrapping_add(src[s + 1]);
            dst[o + 2] = p2.wrapping_add(src[s + 2]);
            dst[o + 3] = 0xFF;
        }
    }
}

pub(crate) async fn read_tight<R: AsyncRead + Unpin>(
    reader: &mut R,
    streams: &mut TightStreams,
    (x, y, w, h): (u16, u16, u16, u16),
) -> io::Result<Vec<u8>> {
    let n = rect_pixels(w, h)?;
    let (wu, hu) = (usize::from(w), usize::from(h));
    let ctl = reader.read_u8().await?;
    streams.reset(ctl);
    if ctl >> 4 == 9 {
        let len = compact_len(reader).await?;
        let mut jpeg = new_rect_frame(x, y, w, h, len);
        jpeg[0] = OP_JPEG;
        reader.read_exact(&mut jpeg[RECT_HEADER_LEN..]).await?;
        return Ok(jpeg);
    }
    let mut frame = new_rect_frame(x, y, w, h, n * 4);
    let px = &mut frame[RECT_HEADER_LEN..];
    match ctl >> 4 {
        8 => {
            let mut p = [0u8; 3];
            reader.read_exact(&mut p).await?;
            for out in px.as_chunks_mut::<4>().0 {
                *out = [p[0], p[1], p[2], 0xFF];
            }
        }
        kind if kind & 0x08 == 0 => {
            let dec = &mut streams.0[usize::from(kind & 0x03)];
            let filter = if kind & 0x04 != 0 {
                reader.read_u8().await?
            } else {
                0
            };
            match filter {
                0 => {
                    let data = tight_data(reader, dec, n * 3).await?;
                    for (out, p) in px
                        .as_chunks_mut::<4>()
                        .0
                        .iter_mut()
                        .zip(data.as_chunks::<3>().0)
                    {
                        *out = [p[0], p[1], p[2], 0xFF];
                    }
                }
                1 => {
                    let size = usize::from(reader.read_u8().await?) + 1;
                    let mut raw = vec![0u8; size * 3];
                    reader.read_exact(&mut raw).await?;
                    let pal: Vec<[u8; 4]> = raw
                        .as_chunks::<3>()
                        .0
                        .iter()
                        .map(|p| [p[0], p[1], p[2], 0xFF])
                        .collect();
                    let row = wu.div_ceil(8);
                    let packed = size <= 2;
                    let data = tight_data(reader, dec, if packed { row * hu } else { n }).await?;
                    let color = |idx: u8| {
                        pal.get(usize::from(idx))
                            .copied()
                            .ok_or_else(|| invalid("Tight palette index"))
                    };
                    let px = px.as_chunks_mut::<4>().0;
                    if packed {
                        for (out, bits) in px.chunks_mut(wu.max(1)).zip(data.chunks(row.max(1))) {
                            for (out, byte) in out.chunks_mut(8).zip(bits) {
                                for (i, out) in out.iter_mut().enumerate() {
                                    *out = color((byte >> (7 - i)) & 1)?;
                                }
                            }
                        }
                    } else {
                        for (out, idx) in px.iter_mut().zip(data) {
                            *out = color(idx)?;
                        }
                    }
                }
                2 => {
                    let data = tight_data(reader, dec, n * 3).await?;
                    ungradient(&data, wu, hu, px);
                }
                _ => return Err(invalid("unknown Tight filter")),
            }
        }
        _ => return Err(invalid("unsupported Tight compression")),
    }
    Ok(frame)
}

/// A Tight rect larger than one frame can hold. Servers send only a solid colour like that (a blank or plain screen).
pub(crate) async fn read_tight_fill<R: AsyncRead + Unpin>(
    reader: &mut R,
    streams: &mut TightStreams,
) -> io::Result<[u8; 4]> {
    let ctl = reader.read_u8().await?;
    if ctl >> 4 != 8 {
        return Err(invalid("rect exceeds maximum frame size"));
    }
    streams.reset(ctl);
    let mut p = [0u8; 3];
    reader.read_exact(&mut p).await?;
    Ok([p[0], p[1], p[2], 0xFF])
}

// ---------- Extended Clipboard ----------

const EXT_TEXT: u32 = 1;
const EXT_CAPS: u32 = 1 << 24;
const EXT_REQUEST: u32 = 1 << 25;
const EXT_PEEK: u32 = 1 << 26;
const EXT_NOTIFY: u32 = 1 << 27;
const EXT_PROVIDE: u32 = 1 << 28;

/// A ClientCutText with a negative length carries an extended clipboard message.
fn ext_message(flags: u32, payload: &[u8]) -> Vec<u8> {
    let len = i32::try_from(4 + payload.len()).unwrap_or(i32::MAX);
    let mut buf = Vec::with_capacity(12 + payload.len());
    buf.extend_from_slice(&[6, 0, 0, 0]);
    buf.extend_from_slice(&(-len).to_be_bytes());
    buf.extend_from_slice(&flags.to_be_bytes());
    buf.extend_from_slice(payload);
    buf
}

/// Our capabilities: text only, every action, up to the clipboard limit.
pub(crate) fn ext_caps() -> Vec<u8> {
    let flags = EXT_CAPS | EXT_REQUEST | EXT_PEEK | EXT_NOTIFY | EXT_PROVIDE | EXT_TEXT;
    ext_message(flags, &(MAX_CUT_TEXT_LEN as u32).to_be_bytes())
}

pub(crate) fn ext_notify(has_text: bool) -> Vec<u8> {
    ext_message(EXT_NOTIFY | if has_text { EXT_TEXT } else { 0 }, &[])
}

fn ext_request() -> Vec<u8> {
    ext_message(EXT_REQUEST | EXT_TEXT, &[])
}

#[cfg(test)]
pub(crate) fn is_ext_provide(message: &[u8]) -> bool {
    message.get(8..12) == Some((EXT_PROVIDE | EXT_TEXT).to_be_bytes().as_slice())
}

pub(crate) fn ext_text_fits(text: &str) -> bool {
    text.len() < MAX_CUT_TEXT_LEN
        && text.len() + text.matches('\n').count() - text.matches("\r\n").count() < MAX_CUT_TEXT_LEN
}

/// Text goes out as zlib-compressed, NUL-terminated UTF-8 with CRLF line ends.
pub(crate) fn ext_provide(text: &str) -> io::Result<Vec<u8>> {
    if !ext_text_fits(text) {
        return Err(invalid("err.vnc.clipboardLimit"));
    }
    let crlf = text.replace("\r\n", "\n").replace('\n', "\r\n");
    let mut body = Vec::with_capacity(crlf.len() + 5);
    body.extend_from_slice(&(crlf.len() as u32 + 1).to_be_bytes());
    body.extend_from_slice(crlf.as_bytes());
    body.push(0);
    let mut z = ZlibEncoder::new(Vec::new(), Compression::fast());
    z.write_all(&body)?;
    Ok(ext_message(EXT_PROVIDE | EXT_TEXT, &z.finish()?))
}

/// `None`: the text is over the clipboard limit.
fn decode_provide(data: &[u8]) -> io::Result<Option<String>> {
    let mut z = ZlibDecoder::new(data);
    let mut len = [0u8; 4];
    z.read_exact(&mut len)?;
    let len = u32::from_be_bytes(len) as usize;
    if len > MAX_CUT_TEXT_LEN + 1 {
        return Ok(None);
    }
    let mut text = vec![0u8; len];
    z.read_exact(&mut text)?;
    if text.last() == Some(&0) {
        text.pop();
    }
    Ok(Some(String::from_utf8_lossy(&text).replace("\r\n", "\n")))
}

/// What the session does with one extended clipboard message from the server.
#[derive(Debug, PartialEq, Eq)]
pub(crate) enum ExtClipAction {
    /// The server supports the extension: reply with our caps; text decides whether we use it.
    Caps {
        text: bool,
    },
    /// Send this message back.
    Reply(Vec<u8>),
    /// The server's clipboard text.
    Text(String),
    /// The server's clipboard text is over the limit.
    TooLarge,
    Ignore,
}

/// `payload` is the flags word and what follows it; `pending` is our clipboard text, if any. With `receive`
/// off the server's clipboard is neither requested nor decoded: it would only be thrown away.
pub(crate) fn handle_ext_clip(
    payload: &[u8],
    pending: Option<&str>,
    receive: bool,
) -> io::Result<ExtClipAction> {
    let flags = u32::from_be_bytes(
        payload
            .get(..4)
            .and_then(|b| b.try_into().ok())
            .ok_or_else(|| invalid("short extended clipboard message"))?,
    );
    let text = flags & EXT_TEXT != 0;
    Ok(if flags & EXT_CAPS != 0 {
        ExtClipAction::Caps { text }
    } else if flags & EXT_REQUEST != 0 {
        match pending.filter(|_| text) {
            Some(t) => ExtClipAction::Reply(ext_provide(t)?),
            None => ExtClipAction::Ignore,
        }
    } else if flags & EXT_PEEK != 0 {
        ExtClipAction::Reply(ext_notify(pending.is_some()))
    } else if flags & EXT_NOTIFY != 0 {
        if text && receive {
            ExtClipAction::Reply(ext_request())
        } else {
            ExtClipAction::Ignore
        }
    } else if flags & EXT_PROVIDE != 0 && text && receive {
        decode_provide(&payload[4..])?.map_or(ExtClipAction::TooLarge, ExtClipAction::Text)
    } else {
        ExtClipAction::Ignore
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use flate2::{Compress, FlushCompress};

    fn zlib_sync(enc: &mut Compress, data: &[u8]) -> Vec<u8> {
        let mut out = Vec::with_capacity(data.len() + 64);
        enc.compress_vec(data, &mut out, FlushCompress::Sync)
            .unwrap();
        out
    }

    #[test]
    fn zrle_subencodings() {
        // 3x2 single tile: raw pixels, solid color, packed 2-color palette, plain RLE, palette RLE
        let (w, h) = (3, 2);
        let red = [255, 0, 0];
        let blue = [0, 0, 255];
        let tiles: Vec<Vec<u8>> = vec![
            [vec![0], [red, blue, red, blue, red, blue].concat()].concat(),
            [vec![1], red.to_vec()].concat(),
            // Palette [red, blue], 1 bit per pixel: 010 / 101
            [
                vec![2],
                red.to_vec(),
                blue.to_vec(),
                vec![0b0100_0000, 0b1010_0000],
            ]
            .concat(),
            // 4 red + 2 blue
            [vec![128], red.to_vec(), vec![3], blue.to_vec(), vec![1]].concat(),
            // Palette RLE: red x5, blue x1
            [vec![130], red.to_vec(), blue.to_vec(), vec![0x80, 4, 1]].concat(),
        ];
        let expect = [
            [red, blue, red, blue, red, blue],
            [red; 6],
            [red, blue, red, blue, red, blue],
            [red, red, red, red, blue, blue],
            [red, red, red, red, red, blue],
        ];
        for (tile, want) in tiles.iter().zip(expect) {
            let mut out = vec![0u8; w * h * 4];
            decode_zrle(tile, w, h, &mut out).unwrap();
            let got: Vec<[u8; 3]> = out
                .as_chunks::<4>()
                .0
                .iter()
                .map(|p| [p[0], p[1], p[2]])
                .collect();
            assert_eq!(got, want);
            assert!(out.as_chunks::<4>().0.iter().all(|p| p[3] == 0xFF));
        }
        // Short data and a run past the tile return an error, no panic
        let mut out = vec![0u8; w * h * 4];
        assert!(decode_zrle(&[0, 1, 2], w, h, &mut out).is_err());
        assert!(decode_zrle(&[128, 1, 2, 3, 200], w, h, &mut out).is_err());
        assert!(decode_zrle(&[7], w, h, &mut out).is_err());
    }

    #[tokio::test]
    async fn zrle_uses_one_zlib_stream_across_rects() {
        let mut enc = Compress::new(Compression::fast(), true);
        let mut dec = Decompress::new(true);
        for color in [[1u8, 2, 3], [4, 5, 6]] {
            // 65 columns are split into two tiles: 64x2 and 1x2, both solid
            let tile = [vec![1], color.to_vec()].concat();
            let z = zlib_sync(&mut enc, &[tile.clone(), tile].concat());
            let wire = [(z.len() as u32).to_be_bytes().to_vec(), z].concat();
            let frame = read_zrle(&mut wire.as_slice(), &mut dec, (7, 8, 65, 2))
                .await
                .unwrap();
            assert_eq!(&frame[..RECT_HEADER_LEN], &[1, 7, 0, 8, 0, 65, 0, 2, 0]);
            let px = frame[RECT_HEADER_LEN..].as_chunks::<4>().0;
            assert_eq!(px.len(), 65 * 2);
            assert!(px.iter().all(|p| *p == [color[0], color[1], color[2], 255]));
        }
    }

    #[tokio::test]
    async fn tight_fill_jpeg_palette_copy_and_gradient() {
        let mut st = TightStreams::default();
        let rect = (0, 0, 2, 2);
        // Doldurma
        let f = read_tight(&mut [0x80u8, 9, 8, 7].as_slice(), &mut st, rect)
            .await
            .unwrap();
        assert!(
            f[RECT_HEADER_LEN..]
                .as_chunks::<4>()
                .0
                .iter()
                .all(|p| *p == [9, 8, 7, 255])
        );
        // JPEG bytes go to the WebView unchanged
        let j = read_tight(&mut [0x90u8, 3, 0xFF, 0xD8, 0xFF].as_slice(), &mut st, rect)
            .await
            .unwrap();
        assert_eq!(j[0], OP_JPEG);
        assert_eq!(&j[RECT_HEADER_LEN..], &[0xFF, 0xD8, 0xFF]);
        // 2-color palette, data under 12 bytes comes uncompressed: rows 10 / 01
        let wire = [
            vec![0x40, 1, 1],
            vec![1, 1, 1, 2, 2, 2],
            vec![0b1000_0000, 0b0100_0000],
        ]
        .concat();
        let p = read_tight(&mut wire.as_slice(), &mut st, rect)
            .await
            .unwrap();
        let px: Vec<u8> = p[RECT_HEADER_LEN..]
            .as_chunks::<4>()
            .0
            .iter()
            .map(|c| c[0])
            .collect();
        assert_eq!(px, vec![2, 1, 1, 2]);
        // Copy filter, 12 bytes: zlib, stream 1
        let mut enc = Compress::new(Compression::fast(), true);
        let raw: Vec<u8> = (1..=12).collect();
        let z = zlib_sync(&mut enc, &raw);
        let wire = [vec![0x10, z.len() as u8], z].concat();
        let c = read_tight(&mut wire.as_slice(), &mut st, rect)
            .await
            .unwrap();
        assert_eq!(
            &c[RECT_HEADER_LEN..RECT_HEADER_LEN + 8],
            &[1, 2, 3, 255, 4, 5, 6, 255]
        );
        // The stream reset bits start a new zlib stream
        let mut enc2 = Compress::new(Compression::fast(), true);
        let z = zlib_sync(&mut enc2, &raw);
        let wire = [vec![0x12, z.len() as u8], z].concat();
        assert!(
            read_tight(&mut wire.as_slice(), &mut st, rect)
                .await
                .is_ok()
        );
        // Unknown compression and filter are errors
        assert!(
            read_tight(&mut [0xA0u8].as_slice(), &mut st, rect)
                .await
                .is_err()
        );
        assert!(
            read_tight(&mut [0x40u8, 9].as_slice(), &mut st, rect)
                .await
                .is_err()
        );
    }

    #[test]
    fn gradient_filter_rebuilds_pixels() {
        // 2x2 pixels: real values from the prediction errors
        let want = [[10u8, 20, 30], [12, 22, 32], [14, 24, 34], [20, 30, 40]];
        let mut data = vec![];
        let mut img = [[0i32; 3]; 4];
        for (i, p) in want.iter().enumerate() {
            let (x, y) = (i % 2, i / 2);
            for c in 0..3 {
                let at = |xx: usize, yy: usize| img[yy * 2 + xx][c];
                let left = if x > 0 { at(x - 1, y) } else { 0 };
                let up = if y > 0 { at(x, y - 1) } else { 0 };
                let ul = if x > 0 && y > 0 { at(x - 1, y - 1) } else { 0 };
                let pred = (left + up - ul).clamp(0, 255) as u8;
                data.push(p[c].wrapping_sub(pred));
                img[i][c] = i32::from(p[c]);
            }
        }
        let mut out = vec![0u8; 16];
        ungradient(&data, 2, 2, &mut out);
        let got: Vec<[u8; 3]> = out
            .as_chunks::<4>()
            .0
            .iter()
            .map(|p| [p[0], p[1], p[2]])
            .collect();
        assert_eq!(got, want);
    }

    #[test]
    fn extended_clipboard_round_trip() {
        // Server capabilities: we answer with our own
        let caps = (EXT_CAPS | EXT_TEXT).to_be_bytes();
        assert_eq!(
            handle_ext_clip(&caps, None, true).unwrap(),
            ExtClipAction::Caps { text: true }
        );
        let ours = ext_caps();
        assert_eq!(&ours[..4], &[6, 0, 0, 0]);
        assert_eq!(i32::from_be_bytes(ours[4..8].try_into().unwrap()), -8);
        // Sunucu metin bildirir: biz isteriz
        let notify = (EXT_NOTIFY | EXT_TEXT).to_be_bytes();
        assert_eq!(
            handle_ext_clip(&notify, None, true).unwrap(),
            ExtClipAction::Reply(ext_request())
        );
        // The server asks: we send our pending text, or nothing when there is none
        let request = (EXT_REQUEST | EXT_TEXT).to_be_bytes();
        assert_eq!(
            handle_ext_clip(&request, None, true).unwrap(),
            ExtClipAction::Ignore
        );
        let ExtClipAction::Reply(provide) =
            handle_ext_clip(&request, Some("çğüş\nİı"), true).unwrap()
        else {
            panic!("provide bekleniyordu");
        };
        // Decode the provide message we send as a server would: UTF-8 and line ends survive
        let len = i32::from_be_bytes(provide[4..8].try_into().unwrap()).unsigned_abs() as usize;
        assert!(is_ext_provide(&provide));
        assert_eq!(provide.len(), 8 + len);
        assert_eq!(
            handle_ext_clip(&provide[8..], None, true).unwrap(),
            ExtClipAction::Text("çğüş\nİı".into())
        );
        // Peek: we tell whether we have text
        let peek = EXT_PEEK.to_be_bytes();
        assert_eq!(
            handle_ext_clip(&peek, Some("x"), true).unwrap(),
            ExtClipAction::Reply(ext_notify(true))
        );
        assert!(handle_ext_clip(&[0, 0], None, true).is_err());
        // Receiving off: the server's text is not requested and a provide is not decoded
        assert_eq!(
            handle_ext_clip(&notify, None, false).unwrap(),
            ExtClipAction::Ignore
        );
        assert_eq!(
            handle_ext_clip(&provide[8..], None, false).unwrap(),
            ExtClipAction::Ignore
        );
    }
}
