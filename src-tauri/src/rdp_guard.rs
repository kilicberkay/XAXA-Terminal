//! Checks server messages before `ironrdp-session` 0.7 sees them. That decoder panics on malformed pointers
//! and on pixels outside the desktop, and a panic ends the whole app (`panic = "abort"`). It also joins
//! fragments without a limit.
use std::collections::HashMap;

use ironrdp::connector::legacy::decode_send_data_indication;
use ironrdp::core::{ReadCursor, decode_cursor};
use ironrdp::graphics::pointer::{DecodedPointer, PointerBitmapTarget, PointerError};
use ironrdp::pdu::Action;
use ironrdp::pdu::bitmap::BitmapData;
use ironrdp::pdu::codecs::rfx::{Block, CodecChannel, RfxRectangle};
use ironrdp::pdu::fast_path::{
    FastPathHeader, FastPathUpdate, FastPathUpdatePdu, Fragmentation, UpdateCode,
};
use ironrdp::pdu::geometry::{InclusiveRectangle, Rectangle as _};
use ironrdp::pdu::pointer::PointerUpdateData;
use ironrdp::pdu::surface_commands::{SurfaceBitsPdu, SurfaceCommand};

/// Largest message a server may send in pieces.
const MAX_MESSAGE: usize = 64 * 1024 * 1024;
/// The client offers 32 cache slots; the decoder keeps a bitmap for every index the server names.
const MAX_CACHED_POINTERS: u16 = 256;
const CODEC_NONE: u8 = 0;
const CODEC_REMOTEFX: u8 = 3;
const RFX_TILE: u32 = 64;

pub(crate) struct ServerGuard {
    fragments: Option<Vec<u8>>,
    /// Bytes of the unfinished message on each static channel.
    channels: HashMap<u16, usize>,
    /// Size of the RemoteFX channel, kept between frames as the decoder does.
    rfx: (u16, u16),
    drdynvc: Option<u16>,
    /// What the last message draws; the decoder only reports the box around all of it.
    pub(crate) changed: Vec<InclusiveRectangle>,
}

impl ServerGuard {
    pub(crate) fn new(drdynvc: Option<u16>) -> Self {
        Self {
            fragments: None,
            channels: HashMap::new(),
            rfx: (0, 0),
            drdynvc,
            changed: Vec::new(),
        }
    }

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
        if self.drdynvc == Some(ctx.channel_id) && dvc_total(data) > MAX_MESSAGE {
            return Err("server message is too large");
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
        self.check_update(desktop, update.update_code, data)
    }

    fn check_update(
        &mut self,
        desktop: (u16, u16),
        code: UpdateCode,
        data: &[u8],
    ) -> Result<bool, &'static str> {
        match FastPathUpdate::decode_with_code(data, code) {
            Ok(FastPathUpdate::Pointer(pointer)) => Ok(pointer_ok(&pointer)),
            Ok(FastPathUpdate::Bitmap(update)) => Ok(update.rectangles.iter().all(|b| {
                let drawn = bitmap_ok(desktop, b);
                self.changed.extend(drawn.clone());
                drawn.is_some()
            })),
            // Never skipped: the frame marker in the same message has to be acknowledged.
            Ok(FastPathUpdate::SurfaceCommands(commands)) => {
                let ok = commands.iter().all(|command| match command {
                    SurfaceCommand::SetSurfaceBits(bits)
                    | SurfaceCommand::StreamSurfaceBits(bits) => self.surface_ok(desktop, bits),
                    SurfaceCommand::FrameMarker(_) => true,
                });
                ok.then_some(true).ok_or("invalid server graphics")
            }
            Err(_) => Ok(true),
        }
    }

    fn surface_ok(&mut self, desktop: (u16, u16), bits: &SurfaceBitsPdu<'_>) -> bool {
        let dst = &bits.destination;
        let ext = &bits.extended_bitmap_data;
        if dst.right <= dst.left || dst.bottom <= dst.top {
            return false;
        }
        match ext.codec_id {
            CODEC_NONE if ext.bpp == 32 => {
                let width = usize::from(dst.right - dst.left);
                self.changed.push(InclusiveRectangle {
                    left: dst.left,
                    top: dst.top,
                    right: dst.right - 1,
                    bottom: dst.bottom - 1,
                });
                rows_fit(desktop, dst.right, dst.top, ext.data.len() / (width * 4))
            }
            CODEC_REMOTEFX => self.rfx_ok(desktop, (dst.left, dst.top), ext.data),
            _ => true,
        }
    }

    fn rfx_ok(&mut self, desktop: (u16, u16), origin: (u16, u16), data: &[u8]) -> bool {
        let mut src = ReadCursor::new(data);
        while !src.is_empty() {
            // The decoder stops at the same broken block with an error.
            let Ok(block) = decode_cursor::<Block<'_>>(&mut src) else {
                return true;
            };
            let ok = match block {
                Block::Channels(channels) => {
                    self.rfx = channels.0.first().map_or((0, 0), |c| {
                        (
                            c.width.try_into().unwrap_or(0),
                            c.height.try_into().unwrap_or(0),
                        )
                    });
                    self.rfx.0 > 0 && self.rfx.1 > 0
                }
                Block::CodecChannel(CodecChannel::Region(region)) => {
                    let whole = [RfxRectangle {
                        x: 0,
                        y: 0,
                        width: self.rfx.0,
                        height: self.rfx.1,
                    }];
                    let rects = if region.rectangles.is_empty() {
                        &whole[..]
                    } else {
                        &region.rectangles
                    };
                    rects.iter().all(|r| {
                        let ok = span_ok(origin.0, r.x, r.width, self.rfx.0, desktop.0)
                            && span_ok(origin.1, r.y, r.height, self.rfx.1, desktop.1);
                        if ok {
                            // Not clipped to the channel: where the decoder clips, the box does not match.
                            self.changed.push(InclusiveRectangle {
                                left: origin.0 + r.x,
                                top: origin.1 + r.y,
                                right: origin.0 + r.x + (r.width - 1),
                                bottom: origin.1 + r.y + (r.height - 1),
                            });
                        }
                        ok
                    })
                }
                Block::CodecChannel(CodecChannel::TileSet(set)) => set.tiles.iter().all(|t| {
                    let end =
                        |start: u16, tile: u16| u32::from(start) + (u32::from(tile) + 1) * RFX_TILE;
                    end(origin.0, t.x) <= u32::from(u16::MAX)
                        && end(origin.1, t.y) <= u32::from(u16::MAX)
                        && [t.y_quant_index, t.cb_quant_index, t.cr_quant_index]
                            .iter()
                            .all(|&i| usize::from(i) < set.quants.len())
                }),
                _ => true,
            };
            if !ok {
                return false;
            }
        }
        true
    }
}

/// The decoder clips a region to the RemoteFX channel, not to the desktop.
fn span_ok(origin: u16, start: u16, len: u16, channel: u16, desktop: u16) -> bool {
    let end = u32::from(origin) + u32::from(start) + u32::from(len);
    len > 0 && end <= u32::from(u16::MAX) && end.min(u32::from(channel)) <= u32::from(desktop)
}

/// `rows` rows from `top`, ending before the exclusive column `right`, are inside the desktop.
fn rows_fit(desktop: (u16, u16), right: u16, top: u16, rows: usize) -> bool {
    right <= desktop.0 && usize::from(top) + rows <= usize::from(desktop.1)
}

/// The pixels the bitmap draws, `None` if some are outside the desktop.
fn bitmap_ok(desktop: (u16, u16), bitmap: &BitmapData<'_>) -> Option<InclusiveRectangle> {
    use ironrdp::pdu::bitmap::Compression;
    let rect = &bitmap.rectangle;
    if rect.right < rect.left || rect.bottom < rect.top || rect.right >= desktop.0 {
        return None;
    }
    let width = usize::from(rect.width());
    // The decoder writes as many rows as the pixels fill, whatever the rectangle's height is.
    let pixels = if bitmap
        .compression_flags
        .contains(Compression::BITMAP_COMPRESSION)
    {
        if bitmap.width == 0 || bitmap.height == 0 {
            return None;
        }
        usize::from(bitmap.width) * usize::from(bitmap.height)
    } else {
        bitmap.bitmap_data.len() / 2
    };
    let rows = pixels / width;
    rows_fit(desktop, rect.right + 1, rect.top, rows).then(|| InclusiveRectangle {
        bottom: rect.bottom.max(rect.top + (rows as u16).saturating_sub(1)),
        ..rect.clone()
    })
}

fn pointer_ok(pointer: &PointerUpdateData<'_>) -> bool {
    let target = PointerBitmapTarget::Accelerated;
    let decoded: Result<DecodedPointer, PointerError> = match pointer {
        PointerUpdateData::Color(p) if p.cache_index < MAX_CACHED_POINTERS => {
            DecodedPointer::decode_color_pointer_attribute(p, target)
        }
        PointerUpdateData::New(p) if p.color_pointer.cache_index < MAX_CACHED_POINTERS => {
            DecodedPointer::decode_pointer_attribute(p, target)
        }
        PointerUpdateData::Large(p) if p.cache_index < MAX_CACHED_POINTERS => {
            DecodedPointer::decode_large_pointer_attribute(p, target)
        }
        PointerUpdateData::Color(_) | PointerUpdateData::New(_) | PointerUpdateData::Large(_) => {
            return false;
        }
        _ => return true,
    };
    decoded.is_ok()
}

/// Announced size of a fragmented dynamic channel message ([MS-RDPEDYC] 2.2.3.1), 0 for other messages.
fn dvc_total(data: &[u8]) -> usize {
    const CMD_DATA_FIRST: u8 = 2;
    let Some(&head) = data.first() else { return 0 };
    if head >> 4 != CMD_DATA_FIRST {
        return 0;
    }
    let int_len = |code: u8| match code & 3 {
        0 => 1,
        1 => 2,
        _ => 4,
    };
    let at = 1 + int_len(head);
    data.get(at..at + int_len(head >> 2)).map_or(0, |b| {
        b.iter().rev().fold(0, |n, &x| n << 8 | usize::from(x))
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use ironrdp::core::{Encode, WriteBuf, encode_vec};
    use ironrdp::graphics::image_processing::PixelFormat;
    use ironrdp::graphics::rlgr;
    use ironrdp::pdu::bitmap::{BitmapUpdateData, Compression};
    use ironrdp::pdu::codecs::rfx::{
        ChannelsPdu, CodecVersionsPdu, ContextPdu, EntropyAlgorithm, FrameBeginPdu, FrameEndPdu,
        OperatingMode, Quant, RegionPdu, RfxChannel, SyncPdu, Tile, TileSetPdu,
    };
    use ironrdp::pdu::fast_path::EncryptionFlags;
    use ironrdp::pdu::geometry::{ExclusiveRectangle, InclusiveRectangle};
    use ironrdp::pdu::mcs::SendDataIndication;
    use ironrdp::pdu::pointer::{ColorPointerAttribute, Point16, PointerAttribute};
    use ironrdp::pdu::surface_commands::ExtendedBitmapDataPdu;
    use ironrdp::pdu::x224::X224;
    use ironrdp::session::fast_path::ProcessorBuilder;
    use ironrdp::session::image::DecodedImage;

    const DESKTOP: (u16, u16) = (128, 96);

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
        ServerGuard::new(None).check(DESKTOP, Action::FastPath, &packet)
    }

    /// Runs the real decoder on an accepted message and returns the painted pixels.
    fn decode(code: UpdateCode, data: &[u8]) -> Vec<u8> {
        assert_eq!(check(code, data), Ok(true));
        let mut image = DecodedImage::new(PixelFormat::RgbA32, DESKTOP.0, DESKTOP.1);
        ProcessorBuilder {
            io_channel_id: 1003,
            user_channel_id: 1007,
            enable_server_pointer: true,
            pointer_software_rendering: false,
        }
        .build()
        .process(
            &mut image,
            &packet(code, Fragmentation::Single, data),
            &mut WriteBuf::new(),
        )
        .unwrap();
        image.data().to_vec()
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
    fn pointers_the_decoder_panics_on_are_skipped() {
        let new = UpdateCode::NewPointer;
        decode(new, &pointer(24, 0, 192));
        assert_eq!(check(new, &pointer(8, 0, 64)), Ok(false));
        assert_eq!(check(new, &pointer(24, 0, 176)), Ok(false));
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
    fn bitmaps_outside_the_desktop_are_skipped() {
        let code = UpdateCode::Bitmap;
        let pixels = decode(code, &bitmap(96, 80, 32, 16, 1024));
        assert_ne!(pixels[pixels.len() - 4..], [0; 4]);
        assert_eq!(check(code, &bitmap(100, 80, 32, 16, 1024)), Ok(false));
        assert_eq!(check(code, &bitmap(96, 81, 32, 16, 1024)), Ok(false));
        // The rectangle fits, its pixels do not.
        assert_eq!(check(code, &bitmap(96, 80, 32, 16, 1088)), Ok(false));
        // 65535 x 65535 compressed pixels: the decoder would allocate gigabytes for them.
        let mut huge = bitmap(96, 80, 32, 16, 1024);
        huge[12..16].fill(0xff);
        huge[18..20].copy_from_slice(&0x0401u16.to_le_bytes());
        assert_eq!(check(code, &huge), Ok(false));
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
    fn surfaces_outside_the_desktop_end_the_session() {
        let code = UpdateCode::SurfaceCommands;
        let raw = vec![0xAA; 32 * 16 * 4];
        decode(code, &surface(CODEC_NONE, (96, 80, 128, 96), &raw));
        for rect in [(97, 80, 129, 96), (96, 81, 128, 97), (0, 0, 0, 0)] {
            assert!(check(code, &surface(CODEC_NONE, rect, &raw)).is_err());
        }

        let whole = (0, 0, 128, 96);
        let rfx_check = |data: &[u8]| check(code, &surface(CODEC_REMOTEFX, whole, data));
        let good = rfx((128, 96), (64, 0, 64, 64), (1, 0));
        let pixels = decode(code, &surface(CODEC_REMOTEFX, whole, &good));
        assert_eq!(pixels[63 * 4 + 3], 0, "outside the region");
        assert_eq!(pixels[64 * 4 + 3], 255);
        assert!(rfx_check(&rfx((128, 96), (64, 0, 64, 64), (1, 1))).is_err());
        assert!(rfx_check(&rfx((200, 96), (64, 0, 136, 64), (1, 0))).is_err());
        assert!(rfx_check(&rfx((0, 96), (64, 0, 64, 64), (1, 0))).is_err());
        assert!(rfx_check(&rfx((128, 96), (64, 0, 64, 64), (1023, 0))).is_err());
    }

    #[test]
    fn remembers_what_a_message_draws() {
        let mut guard = ServerGuard::new(None);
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
        let mut guard = ServerGuard::new(None);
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
        let mut guard = ServerGuard::new(Some(1005));
        let parts = MAX_MESSAGE / part.len();
        // Complete messages do not add up.
        let last = channel_data(1004, 2, &part);
        assert!((0..2 * parts).all(|_| guard.check(DESKTOP, Action::X224, &last) == Ok(true)));
        let more = channel_data(1004, 0, &part);
        assert_eq!(
            (0..2 * parts).find(|_| guard.check(DESKTOP, Action::X224, &more).is_err()),
            Some(parts)
        );
        // A dynamic channel message announces its size: 4-byte length, 1-byte channel id.
        let mut announce = |channel, len: u32| {
            let data = [&[0x28, 7][..], &len.to_le_bytes(), &[0; 8]].concat();
            guard.check(DESKTOP, Action::X224, &channel_data(channel, 3, &data))
        };
        assert_eq!(announce(1005, 4096), Ok(true));
        assert!(announce(1005, u32::MAX).is_err());
        assert_eq!(announce(1006, u32::MAX), Ok(true));
    }
}
