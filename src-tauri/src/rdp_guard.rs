//! Checks server messages before `ironrdp-session` sees them: it joins fragments without a limit and keeps a pointer
//! bitmap for every index the server names. It also notes what a message draws, as the decoder only reports the box
//! around all of it.
use std::collections::HashMap;

use ironrdp::core::{ReadCursor, decode_cursor};
use ironrdp::pdu::Action;
use ironrdp::pdu::bitmap::BitmapData;
use ironrdp::pdu::codecs::rfx::{Block, CodecChannel};
use ironrdp::pdu::fast_path::{
    FastPathHeader, FastPathUpdate, FastPathUpdatePdu, Fragmentation, UpdateCode,
};
use ironrdp::pdu::geometry::InclusiveRectangle;
use ironrdp::pdu::mcs::decode_send_data_indication;
use ironrdp::pdu::pointer::PointerUpdateData;
use ironrdp::pdu::surface_commands::{SurfaceBitsPdu, SurfaceCommand};

/// Largest message a server may send in pieces.
const MAX_MESSAGE: usize = 64 * 1024 * 1024;
/// The client offers 32 cache slots; the decoder keeps a bitmap for every index the server names.
const MAX_CACHED_POINTERS: u16 = 256;
const CODEC_REMOTEFX: u8 = 3;

#[derive(Default)]
pub(crate) struct ServerGuard {
    fragments: Option<Vec<u8>>,
    /// Bytes of the unfinished message on each static channel.
    channels: HashMap<u16, usize>,
    /// Covers what the last message draws.
    pub(crate) changed: Vec<InclusiveRectangle>,
}

impl ServerGuard {
    /// `Ok(true)`: hand the message to the decoder. `Ok(false)`: skip it. `Err`: end the session.
    pub(crate) fn check(
        &mut self,
        desktop: (u16, u16),
        action: Action,
        payload: &[u8],
    ) -> Result<bool, &'static str> {
        self.changed.clear();
        match action {
            Action::FastPath => self.check_fast_path(desktop, payload),
            Action::X224 => self.check_channel(payload).map(|()| true),
        }
    }

    fn check_channel(&mut self, payload: &[u8]) -> Result<(), &'static str> {
        const FLAG_LAST: u32 = 2;
        // Undecodable messages are left to the decoder, which reports them.
        let Ok(ctx) = decode_send_data_indication(payload) else {
            return Ok(());
        };
        let Some((header, data)) = ctx.user_data.split_first_chunk::<8>() else {
            return Ok(());
        };
        let flags = u32::from_le_bytes([header[4], header[5], header[6], header[7]]);
        let pending = self.channels.entry(ctx.channel_id).or_default();
        *pending += data.len();
        if *pending > MAX_MESSAGE {
            return Err("server message is too large");
        }
        if flags & FLAG_LAST != 0 {
            *pending = 0;
        }
        Ok(())
    }

    fn check_fast_path(
        &mut self,
        desktop: (u16, u16),
        payload: &[u8],
    ) -> Result<bool, &'static str> {
        let mut src = ReadCursor::new(payload);
        let Ok(update) = decode_cursor::<FastPathHeader>(&mut src)
            .and_then(|_| decode_cursor::<FastPathUpdatePdu<'_>>(&mut src))
        else {
            return Ok(true);
        };
        let joined;
        let data = match update.fragmentation {
            Fragmentation::Single => {
                self.fragments = None;
                update.data
            }
            Fragmentation::First => {
                self.fragments = Some(update.data.to_vec());
                return Ok(true);
            }
            Fragmentation::Next | Fragmentation::Last => {
                let Some(fragments) = &mut self.fragments else {
                    return Ok(true);
                };
                if fragments.len() + update.data.len() > MAX_MESSAGE {
                    return Err("server message is too large");
                }
                fragments.extend_from_slice(update.data);
                if update.fragmentation == Fragmentation::Next {
                    return Ok(true);
                }
                joined = self.fragments.take().unwrap_or_default();
                &joined
            }
        };
        Ok(self.check_update(desktop, update.update_code, data))
    }

    fn check_update(&mut self, desktop: (u16, u16), code: UpdateCode, data: &[u8]) -> bool {
        // Undecodable messages are left to the decoder, which reports them.
        match FastPathUpdate::decode_with_code(data, code) {
            Ok(FastPathUpdate::Pointer(pointer)) => pointer_ok(&pointer),
            Ok(FastPathUpdate::Bitmap(update)) => {
                let rects = update.rectangles.iter().map(|b| b.rectangle.clone());
                self.changed.extend(rects);
                update.rectangles.iter().all(|b| bitmap_ok(desktop, b))
            }
            Ok(FastPathUpdate::SurfaceCommands(commands)) => {
                for command in &commands {
                    if let SurfaceCommand::SetSurfaceBits(bits)
                    | SurfaceCommand::StreamSurfaceBits(bits) = command
                    {
                        self.note_surface(bits);
                    }
                }
                true
            }
            _ => true,
        }
    }

    fn note_surface(&mut self, bits: &SurfaceBitsPdu<'_>) {
        let (left, top) = (bits.destination.left, bits.destination.top);
        let ext = &bits.extended_bitmap_data;
        if ext.codec_id != CODEC_REMOTEFX {
            self.changed.extend(rect(left, top, ext.width, ext.height));
            return;
        }
        let mut src = ReadCursor::new(ext.data);
        while !src.is_empty() {
            // The decoder stops at the same broken block with an error.
            let Ok(block) = decode_cursor::<Block<'_>>(&mut src) else {
                return;
            };
            if let Block::CodecChannel(CodecChannel::Region(region)) = block {
                if region.rectangles.is_empty() {
                    // All of the channel: larger than any box, so the box is sent.
                    self.changed.extend(rect(0, 0, u16::MAX, u16::MAX));
                }
                // The decoder clips these to the RemoteFX channel; then its box does not match and is sent whole.
                let rects = region.rectangles.iter().filter_map(|r| {
                    rect(
                        left.checked_add(r.x)?,
                        top.checked_add(r.y)?,
                        r.width,
                        r.height,
                    )
                });
                self.changed.extend(rects);
            }
        }
    }
}

fn rect(left: u16, top: u16, width: u16, height: u16) -> Option<InclusiveRectangle> {
    Some(InclusiveRectangle {
        left,
        top,
        right: left.checked_add(width.checked_sub(1)?)?,
        bottom: top.checked_add(height.checked_sub(1)?)?,
    })
}

/// The decoder checks the rectangle and the height, but allocates rows of any width. Rows are padded by a few pixels.
fn bitmap_ok(desktop: (u16, u16), bitmap: &BitmapData<'_>) -> bool {
    bitmap.width <= desktop.0.saturating_add(64)
}

fn pointer_ok(pointer: &PointerUpdateData<'_>) -> bool {
    match pointer {
        PointerUpdateData::Color(p) => p.cache_index < MAX_CACHED_POINTERS,
        PointerUpdateData::New(p) => p.color_pointer.cache_index < MAX_CACHED_POINTERS,
        PointerUpdateData::Large(p) => p.cache_index < MAX_CACHED_POINTERS,
        _ => true,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use ironrdp::core::{Encode, WriteBuf, encode_vec};
    use ironrdp::graphics::image_processing::PixelFormat;
    use ironrdp::graphics::rlgr;
    use ironrdp::pdu::bitmap::{BitmapUpdateData, Compression};
    use ironrdp::pdu::codecs::rfx::RfxRectangle;
    use ironrdp::pdu::codecs::rfx::{
        ChannelsPdu, CodecVersionsPdu, ContextPdu, EntropyAlgorithm, FrameBeginPdu, FrameEndPdu,
        OperatingMode, Quant, RegionPdu, RfxChannel, SyncPdu, Tile, TileSetPdu,
    };
    use ironrdp::pdu::fast_path::EncryptionFlags;
    use ironrdp::pdu::geometry::ExclusiveRectangle;
    use ironrdp::pdu::geometry::Rectangle as _;
    use ironrdp::pdu::mcs::SendDataIndication;
    use ironrdp::pdu::pointer::{ColorPointerAttribute, Point16, PointerAttribute};
    use ironrdp::pdu::surface_commands::ExtendedBitmapDataPdu;
    use ironrdp::pdu::x224::X224;
    use ironrdp::session::fast_path::{ProcessorBuilder, UpdateKind};
    use ironrdp::session::image::DecodedImage;

    const DESKTOP: (u16, u16) = (128, 96);
    const CODEC_NONE: u8 = 0;

    fn packet(code: UpdateCode, fragmentation: Fragmentation, data: &[u8]) -> Vec<u8> {
        let update = encode_vec(&FastPathUpdatePdu {
            fragmentation,
            update_code: code,
            compression_flags: None,
            compression_type: None,
            data,
        })
        .unwrap();
        let header = FastPathHeader::new(EncryptionFlags::empty(), update.len());
        [encode_vec(&header).unwrap(), update].concat()
    }

    fn check(code: UpdateCode, data: &[u8]) -> Result<bool, &'static str> {
        let packet = packet(code, Fragmentation::Single, data);
        ServerGuard::default().check(DESKTOP, Action::FastPath, &packet)
    }

    /// Runs the real decoder and returns the painted pixels.
    fn decode(code: UpdateCode, data: &[u8]) -> Vec<u8> {
        let mut image = DecodedImage::new(PixelFormat::RgbA32, DESKTOP.0, DESKTOP.1);
        let _ = decode_into(&mut image, code, data);
        image.data().to_vec()
    }

    fn decode_into(
        image: &mut DecodedImage,
        code: UpdateCode,
        data: &[u8],
    ) -> ironrdp::session::SessionResult<Vec<UpdateKind>> {
        ProcessorBuilder {
            io_channel_id: 1003,
            user_channel_id: 1007,
            share_id: 0,
            enable_server_pointer: true,
            pointer_software_rendering: false,
        }
        .build()
        .process(
            image,
            &packet(code, Fragmentation::Single, data),
            &mut WriteBuf::new(),
            &mut None,
        )
    }

    fn pointer(bpp: u16, cache_index: u16, xor_len: usize) -> Vec<u8> {
        let xor = vec![7; xor_len];
        encode_vec(&PointerAttribute {
            xor_bpp: bpp,
            color_pointer: ColorPointerAttribute {
                cache_index,
                hot_spot: Point16 { x: 1, y: 1 },
                width: 8,
                height: 8,
                xor_mask: &xor,
                and_mask: &[0; 16],
            },
        })
        .unwrap()
    }

    #[test]
    fn pointers_beyond_the_cache_are_skipped() {
        let new = UpdateCode::NewPointer;
        assert_eq!(check(new, &pointer(24, 0, 192)), Ok(true));
        // Every index would keep one more bitmap.
        assert_eq!(check(new, &pointer(24, 256, 192)), Ok(false));
    }

    fn bitmap(left: u16, top: u16, w: u16, h: u16, bytes: usize) -> Vec<u8> {
        let data = vec![0xAA; bytes];
        encode_vec(&FastPathUpdate::Bitmap(BitmapUpdateData {
            rectangles: vec![BitmapData {
                rectangle: InclusiveRectangle {
                    left,
                    top,
                    right: left + w - 1,
                    bottom: top + h - 1,
                },
                width: w,
                height: h,
                bits_per_pixel: 16,
                compression_flags: Compression::empty(),
                compressed_data_header: None,
                bitmap_data: &data,
            }],
        }))
        .unwrap()
    }

    #[test]
    fn bitmaps_outside_the_desktop_are_not_painted() {
        let code = UpdateCode::Bitmap;
        let blank = vec![0; 128 * 96 * 4];
        let pixels = decode(code, &bitmap(96, 80, 32, 16, 1024));
        assert_ne!(pixels[pixels.len() - 4..], [0; 4]);
        assert_eq!(decode(code, &bitmap(100, 80, 32, 16, 1024)), blank);
        assert_eq!(decode(code, &bitmap(96, 81, 32, 16, 1024)), blank);
        // The rectangle fits, its pixels do not.
        assert_eq!(decode(code, &bitmap(96, 80, 32, 16, 1088)), blank);
        // 65535 compressed pixels in a row: the decoder would allocate hundreds of megabytes on a large desktop.
        let mut wide = bitmap(96, 80, 32, 16, 1024);
        assert_eq!(check(code, &wide), Ok(true));
        wide[12..14].fill(0xff);
        assert_eq!(check(code, &wide), Ok(false));
    }

    fn surface(codec: u8, rect: (u16, u16, u16, u16), data: &[u8]) -> Vec<u8> {
        encode_vec(&FastPathUpdate::SurfaceCommands(vec![
            SurfaceCommand::SetSurfaceBits(SurfaceBitsPdu {
                destination: ExclusiveRectangle {
                    left: rect.0,
                    top: rect.1,
                    right: rect.2,
                    bottom: rect.3,
                },
                extended_bitmap_data: ExtendedBitmapDataPdu {
                    bpp: 32,
                    codec_id: codec,
                    width: rect.2.wrapping_sub(rect.0),
                    height: rect.3.wrapping_sub(rect.1),
                    header: None,
                    data,
                },
            }),
        ]))
        .unwrap()
    }

    fn rfx(channel: (i16, i16), region: (u16, u16, u16, u16), tile: (u16, u8)) -> Vec<u8> {
        let mut coded = vec![0; 16384];
        let len = rlgr::encode(EntropyAlgorithm::Rlgr3, &[0; 4096], &mut coded).unwrap();
        let coded = &coded[..len];
        let mut out = Vec::new();
        for block in [
            Block::Sync(SyncPdu),
            Block::CodecVersions(CodecVersionsPdu),
            Block::Channels(ChannelsPdu(vec![RfxChannel {
                width: channel.0,
                height: channel.1,
            }])),
            Block::CodecChannel(CodecChannel::Context(ContextPdu {
                flags: OperatingMode::empty(),
                entropy_algorithm: EntropyAlgorithm::Rlgr3,
            })),
            Block::CodecChannel(CodecChannel::FrameBegin(FrameBeginPdu {
                index: 0,
                number_of_regions: 1,
            })),
            Block::CodecChannel(CodecChannel::Region(RegionPdu {
                rectangles: vec![RfxRectangle {
                    x: region.0,
                    y: region.1,
                    width: region.2,
                    height: region.3,
                }],
            })),
            Block::CodecChannel(CodecChannel::TileSet(TileSetPdu {
                entropy_algorithm: EntropyAlgorithm::Rlgr3,
                quants: vec![Quant {
                    ll3: 6,
                    lh3: 6,
                    hl3: 6,
                    hh3: 6,
                    lh2: 7,
                    hl2: 7,
                    hh2: 8,
                    lh1: 8,
                    hl1: 8,
                    hh1: 9,
                }],
                tiles: vec![Tile {
                    y_quant_index: 0,
                    cb_quant_index: tile.1,
                    cr_quant_index: 0,
                    x: tile.0,
                    y: 0,
                    y_data: coded,
                    cb_data: coded,
                    cr_data: coded,
                }],
            })),
            Block::CodecChannel(CodecChannel::FrameEnd(FrameEndPdu)),
        ] {
            out.extend(encode_vec(&block).unwrap());
        }
        out
    }

    #[test]
    fn surfaces_outside_the_desktop_are_not_painted() {
        let code = UpdateCode::SurfaceCommands;
        let blank = vec![0; 128 * 96 * 4];
        let raw = vec![0xAA; 32 * 16 * 4];
        assert_ne!(
            decode(code, &surface(CODEC_NONE, (96, 80, 128, 96), &raw)),
            blank
        );
        for rect in [(97, 80, 129, 96), (96, 81, 128, 97), (0, 0, 0, 0)] {
            assert_eq!(decode(code, &surface(CODEC_NONE, rect, &raw)), blank);
        }

        let rfx = |channel, region, tile| {
            surface(CODEC_REMOTEFX, (0, 0, 128, 96), &rfx(channel, region, tile))
        };
        let pixels = decode(code, &rfx((128, 96), (64, 0, 64, 64), (1, 0)));
        assert_eq!(pixels[63 * 4 + 3], 0, "outside the region");
        assert_eq!(pixels[64 * 4 + 3], 255);
        for bad in [
            rfx((128, 96), (64, 0, 64, 64), (1, 1)),
            rfx((200, 96), (64, 0, 136, 64), (1, 0)),
            rfx((0, 96), (64, 0, 64, 64), (1, 0)),
            rfx((128, 96), (64, 0, 64, 64), (1023, 0)),
        ] {
            assert_eq!(decode(code, &bad), blank);
        }
    }

    /// A panic ends the whole app, and a drawn pixel that `changed` leaves out would stay old on the screen.
    #[test]
    fn broken_messages_neither_panic_nor_draw_unseen() {
        let whole = (0, 0, 128, 96);
        let mut compressed = bitmap(32, 16, 32, 16, 300);
        compressed[18] = 1;
        let mut deep = compressed.clone();
        deep[16] = 32;
        let rfx = rfx((128, 96), (64, 0, 64, 64), (1, 0));
        let samples = [
            (UpdateCode::Bitmap, bitmap(96, 80, 32, 16, 1024)),
            (UpdateCode::Bitmap, compressed),
            (UpdateCode::Bitmap, deep),
            (UpdateCode::NewPointer, pointer(24, 0, 192)),
            (UpdateCode::NewPointer, pointer(8, 0, 64)),
            (UpdateCode::ColorPointer, pointer(24, 0, 192)[2..].to_vec()),
            (
                UpdateCode::SurfaceCommands,
                surface(CODEC_NONE, (96, 80, 128, 96), &[0xAA; 32 * 16 * 4]),
            ),
            (
                UpdateCode::SurfaceCommands,
                surface(1, (0, 0, 32, 16), &[9; 700]),
            ),
            (
                UpdateCode::SurfaceCommands,
                surface(CODEC_REMOTEFX, whole, &rfx),
            ),
        ];
        let mut seed = 0x2545_F491_4F6C_DD1Du64;
        let mut random = |below: usize| {
            seed ^= seed << 13;
            seed ^= seed >> 7;
            seed ^= seed << 17;
            (seed >> 11) as usize % below
        };
        let rounds = std::env::var("XAXA_FUZZ_ROUNDS").map_or(300, |n| n.parse().unwrap());
        let mut drawn = 0;
        for round in 0..rounds * samples.len() {
            let (code, sample) = &samples[round % samples.len()];
            let mut data = sample.clone();
            for _ in 0..random(4) {
                // Mostly in the headers, where the sizes are.
                let end = if random(3) > 0 {
                    data.len().min(130)
                } else {
                    data.len()
                };
                let at = random(end);
                data[at] = [0, 1, 0x7f, 0x80, 0xff, random(256) as u8][random(6)];
            }
            if random(8) == 0 {
                data.truncate(random(data.len()));
            }
            let mut guard = ServerGuard::default();
            let message = packet(*code, Fragmentation::Single, &data);
            if guard.check(DESKTOP, Action::FastPath, &message) != Ok(true) {
                continue;
            }
            let mut image = DecodedImage::new(PixelFormat::RgbA32, DESKTOP.0, DESKTOP.1);
            let Ok(updates) = decode_into(&mut image, *code, &data) else {
                continue;
            };
            let Some(region) = updates.iter().find_map(|u| match u {
                UpdateKind::Region(r) => Some(r.clone()),
                _ => None,
            }) else {
                continue;
            };
            let union = guard.changed.iter().cloned().reduce(|a, b| a.union(&b));
            let seen = if union.as_ref() == Some(&region) {
                drawn += 1;
                &guard.changed[..]
            } else {
                std::slice::from_ref(&region)
            };
            for (at, pixel) in image.data().as_chunks::<4>().0.iter().enumerate() {
                let (x, y) = ((at % 128) as u16, (at / 128) as u16);
                let inside = |r: &InclusiveRectangle| {
                    (r.left..=r.right).contains(&x) && (r.top..=r.bottom).contains(&y)
                };
                assert!(
                    *pixel == [0; 4] || seen.iter().any(inside),
                    "{code:?} {x},{y} {region:?} {seen:?}"
                );
            }
        }
        assert!(drawn > rounds, "only {drawn} messages were drawn");
    }

    #[test]
    fn remembers_what_a_message_draws() {
        let mut guard = ServerGuard::default();
        let mut changed = |code, data: &[u8]| {
            let packet = packet(code, Fragmentation::Single, data);
            guard.check(DESKTOP, Action::FastPath, &packet).unwrap();
            let edges = |r: &InclusiveRectangle| (r.left, r.top, r.right, r.bottom);
            guard.changed.iter().map(edges).collect::<Vec<_>>()
        };
        let bitmap = bitmap(96, 80, 32, 16, 1024);
        assert_eq!(changed(UpdateCode::Bitmap, &bitmap), [(96, 80, 127, 95)]);
        let code = UpdateCode::SurfaceCommands;
        let raw = surface(CODEC_NONE, (8, 9, 40, 25), &[0; 32 * 16 * 4]);
        assert_eq!(changed(code, &raw), [(8, 9, 39, 24)]);
        let data = rfx((128, 96), (64, 0, 64, 64), (1, 0));
        let data = surface(CODEC_REMOTEFX, (0, 0, 128, 96), &data);
        assert_eq!(changed(code, &data), [(64, 0, 127, 63)]);
        // Nothing is left over for a message that draws nothing.
        assert_eq!(changed(UpdateCode::HiddenPointer, &[]), []);
    }

    #[test]
    fn endless_fragments_end_the_session() {
        let part = vec![0; 16 * 1024];
        let mut guard = ServerGuard::default();
        let mut send = |fragmentation| {
            let packet = packet(UpdateCode::Bitmap, fragmentation, &part);
            guard.check(DESKTOP, Action::FastPath, &packet)
        };
        assert_eq!(send(Fragmentation::First), Ok(true));
        let parts = MAX_MESSAGE / part.len();
        assert_eq!(
            (0..2 * parts).find(|_| send(Fragmentation::Next).is_err()),
            Some(parts - 1)
        );
    }

    fn channel_data(channel_id: u16, flags: u32, data: &[u8]) -> Vec<u8> {
        let user_data = [&[0; 4][..], &flags.to_le_bytes(), data].concat();
        let pdu = X224(SendDataIndication {
            initiator_id: 1007,
            channel_id,
            user_data: user_data.into(),
        });
        let mut out = vec![0; pdu.size()];
        ironrdp::core::encode(&pdu, &mut out).unwrap();
        out
    }

    #[test]
    fn endless_channel_messages_end_the_session() {
        let part = vec![0; 16 * 1024];
        let mut guard = ServerGuard::default();
        let parts = MAX_MESSAGE / part.len();
        // Complete messages do not add up.
        let last = channel_data(1004, 2, &part);
        assert!((0..2 * parts).all(|_| guard.check(DESKTOP, Action::X224, &last) == Ok(true)));
        let more = channel_data(1004, 0, &part);
        assert_eq!(
            (0..2 * parts).find(|_| guard.check(DESKTOP, Action::X224, &more).is_err()),
            Some(parts)
        );
    }
}
