//! Pure-Rust MS-RDPEA (`RDPSND`) static virtual channel processor.
//!
//! Handles the complete client-side RDPSND state machine over the `rdpsnd`
//! static virtual channel, including:
//! - `SNDC_FORMATS` (`0x07`) negotiation + `SNDC_QUALITYMODE` (`0x0C`) for v6+
//! - `SNDC_TRAINING` (`0x06`) echo confirmation
//! - `SNDC_WAVE` (`0x02`) two-PDU `WaveInfo` + raw `Wave` reconstruction
//! - `SNDC_WAVE2` (`0x0D`) single-PDU wave playback
//! - Graceful handling of `SNDC_CLOSE`, `SNDC_SETVOLUME`, `SNDC_SETPITCH`,
//!   and `SNDC_CRYPTKEY` without ever wedging into a permanently stopped state.

use ironrdp::core::{Encode, EncodeResult, WriteCursor, ensure_size, impl_as_any};
use ironrdp::pdu::PduResult;
use ironrdp::pdu::gcc::ChannelName;
use ironrdp::svc::{CompressionCondition, SvcClientProcessor, SvcEncode, SvcMessage, SvcProcessor};
use tokio::sync::mpsc;

// MS-RDPEA PDU message types (§2.2.1 SNDPROLOG)
const SNDC_CLOSE: u8 = 0x01;
const SNDC_WAVE: u8 = 0x02;
const SNDC_SETVOLUME: u8 = 0x03;
const SNDC_SETPITCH: u8 = 0x04;
const SNDC_WAVECONFIRM: u8 = 0x05;
const SNDC_TRAINING: u8 = 0x06;
const SNDC_FORMATS: u8 = 0x07;
const SNDC_CRYPTKEY: u8 = 0x08;
const SNDC_QUALITYMODE: u8 = 0x0C;
const SNDC_WAVE2: u8 = 0x0D;

// MS-RDPEA format & capability constants
const WAVE_FORMAT_PCM: u16 = 0x0001;
const TSSNDCAPS_ALIVE: u32 = 0x0000_0001;
const TSSNDCAPS_VOLUME: u32 = 0x0000_0002;
const DEFAULT_VOLUME: u32 = 0xFFFF_FFFF;
const DEFAULT_PITCH: u32 = 0x0001_0000;
const MAX_CLIENT_VERSION: u16 = 8;
const HIGH_QUALITY: u16 = 0x0002;

/// Decoded PCM audio frame delivered to the playback pipeline.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AudioChunk {
    pub sample_rate: u32,
    pub channels: u8,
    pub bits_per_sample: u8,
    pub pcm: Vec<u8>,
}

/// Raw `AUDIO_FORMAT` entry as advertised by the server in `SNDC_FORMATS`
/// (MS-RDPEA §2.2.2.1.1).
#[derive(Debug, Clone, PartialEq, Eq)]
struct AudioFormatEntry {
    format_tag: u16,
    channels: u16,
    samples_per_sec: u32,
    avg_bytes_per_sec: u32,
    block_align: u16,
    bits_per_sample: u16,
    extra_data: Vec<u8>,
}

impl AudioFormatEntry {
    const FIXED_SIZE: usize = 18;

    fn is_supported_pcm(&self) -> bool {
        self.format_tag == WAVE_FORMAT_PCM
            && self.bits_per_sample == 16
            && matches!(self.channels, 1 | 2)
            && matches!(self.samples_per_sec, 22_050 | 44_100 | 48_000)
    }

    fn encoded_len(&self) -> usize {
        Self::FIXED_SIZE + self.extra_data.len()
    }

    fn encode_into(&self, dst: &mut Vec<u8>) {
        dst.extend_from_slice(&self.format_tag.to_le_bytes());
        dst.extend_from_slice(&self.channels.to_le_bytes());
        dst.extend_from_slice(&self.samples_per_sec.to_le_bytes());
        dst.extend_from_slice(&self.avg_bytes_per_sec.to_le_bytes());
        dst.extend_from_slice(&self.block_align.to_le_bytes());
        dst.extend_from_slice(&self.bits_per_sample.to_le_bytes());
        let cb_size = u16::try_from(self.extra_data.len()).unwrap_or(0);
        dst.extend_from_slice(&cb_size.to_le_bytes());
        dst.extend_from_slice(&self.extra_data[..usize::from(cb_size)]);
    }
}

/// State carried from a `WaveInfo` PDU (`SNDC_WAVE`, §2.2.3.3) to the
/// immediately following raw `Wave` PDU (§2.2.3.4).
#[derive(Debug, Clone, Copy)]
struct PendingWave {
    timestamp: u16,
    format_no: u16,
    block_no: u8,
    first_four: [u8; 4],
}

/// Minimal `SvcEncode` wrapper for pre-encoded RDPSND PDU bytes.
struct RawSvcBytes(Vec<u8>);

impl Encode for RawSvcBytes {
    fn encode(&self, dst: &mut WriteCursor<'_>) -> EncodeResult<()> {
        ensure_size!(in: dst, size: self.0.len());
        dst.write_slice(&self.0);
        Ok(())
    }

    fn name(&self) -> &'static str {
        "RDPSND_RAW_PDU"
    }

    fn size(&self) -> usize {
        self.0.len()
    }
}

impl SvcEncode for RawSvcBytes {}

/// Pure-Rust `rdpsnd` static virtual channel processor supporting both
/// `WaveInfo + Wave` (`SNDC_WAVE`) and `Wave2` (`SNDC_WAVE2`).
#[derive(Debug)]
pub struct XaxaRdpsndSvc {
    tx: mpsc::UnboundedSender<AudioChunk>,
    server_formats: Vec<AudioFormatEntry>,
    pending_wave: Option<PendingWave>,
    volume: [u16; 2],
}

impl XaxaRdpsndSvc {
    pub const CHANNEL_NAME: ChannelName = ChannelName::from_static(b"rdpsnd\0\0");

    pub fn new(tx: mpsc::UnboundedSender<AudioChunk>) -> Self {
        Self {
            tx,
            server_formats: Vec::new(),
            pending_wave: None,
            volume: [u16::MAX; 2],
        }
    }

    fn emit_pcm(&self, format_no: u16, mut pcm: Vec<u8>) {
        let Some(format) = self
            .server_formats
            .iter()
            .filter(|f| f.is_supported_pcm())
            .nth(usize::from(format_no))
        else {
            return;
        };
        let sample_rate = format.samples_per_sec;
        let channels = format.channels as u8;
        let bits_per_sample = format.bits_per_sample as u8;
        if self.volume != [u16::MAX; 2] {
            for (i, sample) in pcm.as_chunks_mut::<2>().0.iter_mut().enumerate() {
                let value = i32::from(i16::from_le_bytes([sample[0], sample[1]]));
                let gain = i32::from(self.volume[i % usize::from(channels)]);
                sample.copy_from_slice(&((value * gain / 65535) as i16).to_le_bytes());
            }
        }
        let _ = self.tx.send(AudioChunk {
            sample_rate,
            channels,
            bits_per_sample,
            pcm,
        });
    }

    fn handle_server_formats(&mut self, body: &[u8]) -> Vec<SvcMessage> {
        // ServerAudioFormatPdu fixed header (MS-RDPEA §2.2.2.1): 20 bytes
        //   0..4   dwFlags (u32)
        //   4..8   dwVolume (u32)
        //   8..12  dwPitch (u32)
        //  12..14  wDGramPort (u16)
        //  14..16  wNumberOfFormats (u16)
        //  16      cLastBlockConfirmed (u8)
        //  17..19  wVersion (u16)
        //  19      bPad (u8)
        if body.len() < 20 {
            return Vec::new();
        }

        let n_formats = usize::from(u16::from_le_bytes([body[14], body[15]]));
        let server_version = u16::from_le_bytes([body[17], body[18]]);

        self.server_formats.clear();
        self.pending_wave = None;

        let mut offset = 20usize;
        for _ in 0..n_formats {
            if offset + AudioFormatEntry::FIXED_SIZE > body.len() {
                break;
            }
            let format_tag = u16::from_le_bytes([body[offset], body[offset + 1]]);
            let channels = u16::from_le_bytes([body[offset + 2], body[offset + 3]]);
            let samples_per_sec = u32::from_le_bytes([
                body[offset + 4],
                body[offset + 5],
                body[offset + 6],
                body[offset + 7],
            ]);
            let avg_bytes_per_sec = u32::from_le_bytes([
                body[offset + 8],
                body[offset + 9],
                body[offset + 10],
                body[offset + 11],
            ]);
            let block_align = u16::from_le_bytes([body[offset + 12], body[offset + 13]]);
            let bits_per_sample = u16::from_le_bytes([body[offset + 14], body[offset + 15]]);
            let cb_size = usize::from(u16::from_le_bytes([body[offset + 16], body[offset + 17]]));

            let data_start = offset + AudioFormatEntry::FIXED_SIZE;
            let Some(data_end) = data_start.checked_add(cb_size) else {
                break;
            };
            if data_end > body.len() {
                break;
            }

            self.server_formats.push(AudioFormatEntry {
                format_tag,
                channels,
                samples_per_sec,
                avg_bytes_per_sec,
                block_align,
                bits_per_sample,
                extra_data: body[data_start..data_end].to_vec(),
            });

            offset = data_end;
        }

        let matched: Vec<_> = self
            .server_formats
            .iter()
            .filter(|f| f.is_supported_pcm())
            .collect();

        let client_version = server_version.min(MAX_CLIENT_VERSION);
        let mut responses = Vec::with_capacity(if server_version >= 6 { 2 } else { 1 });
        responses.push(encode_client_formats(client_version, &matched));

        if server_version >= 6 {
            responses.push(encode_quality_mode_high());
        }

        responses
    }
}

impl_as_any!(XaxaRdpsndSvc);

impl SvcProcessor for XaxaRdpsndSvc {
    fn channel_name(&self) -> ChannelName {
        Self::CHANNEL_NAME
    }

    fn compression_condition(&self) -> CompressionCondition {
        CompressionCondition::Never
    }

    fn process(&mut self, payload: &[u8]) -> PduResult<Vec<SvcMessage>> {
        // 1. Complete the 2-PDU WaveInfo + Wave sequence (MS-RDPEA §2.2.3.4).
        //    The Wave PDU has NO SNDPROLOG header: bytes 0..4 are padding and
        //    bytes 4.. are the remaining PCM bytes after `first_four`.
        if let Some(pw) = self.pending_wave.take() {
            let tail = if payload.len() >= 4 {
                &payload[4..]
            } else {
                &[]
            };
            let mut pcm = Vec::with_capacity(4 + tail.len());
            pcm.extend_from_slice(&pw.first_four);
            pcm.extend_from_slice(tail);
            self.emit_pcm(pw.format_no, pcm);
            return Ok(vec![encode_wave_confirm(pw.timestamp, pw.block_no)]);
        }

        // 2. Parse the standard 4-byte RDPSND header (SNDPROLOG).
        if payload.len() < 4 {
            return Ok(Vec::new());
        }

        let msg_type = payload[0];
        let body_size = usize::from(u16::from_le_bytes([payload[2], payload[3]]));
        let body = &payload[4..];

        match msg_type {
            SNDC_FORMATS => Ok(self.handle_server_formats(body)),

            SNDC_TRAINING => {
                if body.len() < 4 {
                    return Ok(Vec::new());
                }
                let timestamp = u16::from_le_bytes([body[0], body[1]]);
                let pack_size = u16::from_le_bytes([body[2], body[3]]);
                Ok(vec![encode_training_confirm(timestamp, pack_size)])
            }

            SNDC_WAVE => {
                // WaveInfo PDU (MS-RDPEA §2.2.3.3):
                //   0..2  wTimeStamp (u16)
                //   2..4  wFormatNo (u16)
                //   4     cBlockNo (u8)
                //   5..8  bPad ([u8; 3])
                //   8..12 Data ([u8; 4] — first 4 bytes of PCM)
                if body.len() < 12 {
                    return Ok(Vec::new());
                }
                let timestamp = u16::from_le_bytes([body[0], body[1]]);
                let format_no = u16::from_le_bytes([body[2], body[3]]);
                let block_no = body[4];
                let first_four = [body[8], body[9], body[10], body[11]];
                self.pending_wave = Some(PendingWave {
                    timestamp,
                    format_no,
                    block_no,
                    first_four,
                });
                Ok(Vec::new())
            }

            SNDC_WAVE2 => {
                // Wave2 PDU (MS-RDPEA §2.2.3.8):
                //   0..2  wTimeStamp (u16)
                //   2..4  wFormatNo (u16)
                //   4     cBlockNo (u8)
                //   5..8  bPad ([u8; 3])
                //   8..12 dwAudioTimeStamp (u32)
                //  12..   Data (PCM)
                if body.len() < 12 {
                    return Ok(Vec::new());
                }
                let timestamp = u16::from_le_bytes([body[0], body[1]]);
                let format_no = u16::from_le_bytes([body[2], body[3]]);
                let block_no = body[4];
                let pcm_end = if body_size >= 12 && body_size <= body.len() {
                    body_size
                } else {
                    body.len()
                };
                let pcm = body[12..pcm_end].to_vec();
                self.emit_pcm(format_no, pcm);
                Ok(vec![encode_wave_confirm(timestamp, block_no)])
            }

            SNDC_SETVOLUME if body.len() >= 4 => {
                self.volume = [
                    u16::from_le_bytes([body[0], body[1]]),
                    u16::from_le_bytes([body[2], body[3]]),
                ];
                Ok(Vec::new())
            }
            SNDC_CLOSE | SNDC_SETPITCH | SNDC_CRYPTKEY => Ok(Vec::new()),

            _ => Ok(Vec::new()),
        }
    }
}

impl SvcClientProcessor for XaxaRdpsndSvc {}

fn encode_client_formats(version: u16, formats: &[&AudioFormatEntry]) -> SvcMessage {
    let mut included: Vec<&AudioFormatEntry> = Vec::with_capacity(formats.len());
    let mut body_len = 20usize;
    for &fmt in formats {
        if body_len + fmt.encoded_len() > usize::from(u16::MAX) {
            break;
        }
        body_len += fmt.encoded_len();
        included.push(fmt);
    }

    let mut buf = Vec::with_capacity(4 + body_len);
    // SNDPROLOG
    buf.push(SNDC_FORMATS);
    buf.push(0x00);
    buf.extend_from_slice(&(body_len as u16).to_le_bytes());

    // ClientAudioFormatPdu fixed header (20 bytes)
    let flags = TSSNDCAPS_ALIVE | TSSNDCAPS_VOLUME;
    buf.extend_from_slice(&flags.to_le_bytes());
    buf.extend_from_slice(&DEFAULT_VOLUME.to_le_bytes());
    buf.extend_from_slice(&DEFAULT_PITCH.to_le_bytes());
    buf.extend_from_slice(&0u16.to_le_bytes()); // wDGramPort
    buf.extend_from_slice(&(included.len() as u16).to_le_bytes()); // wNumberOfFormats
    buf.push(0x00); // cLastBlockConfirmed
    buf.extend_from_slice(&version.to_le_bytes()); // wVersion
    buf.push(0x00); // bPad

    for fmt in included {
        fmt.encode_into(&mut buf);
    }

    SvcMessage::from(RawSvcBytes(buf))
}

fn encode_quality_mode_high() -> SvcMessage {
    let mut buf = Vec::with_capacity(8);
    buf.push(SNDC_QUALITYMODE);
    buf.push(0x00);
    buf.extend_from_slice(&4u16.to_le_bytes());
    buf.extend_from_slice(&HIGH_QUALITY.to_le_bytes());
    buf.extend_from_slice(&0u16.to_le_bytes()); // Reserved
    SvcMessage::from(RawSvcBytes(buf))
}

fn encode_training_confirm(timestamp: u16, pack_size: u16) -> SvcMessage {
    let mut buf = Vec::with_capacity(8);
    buf.push(SNDC_TRAINING);
    buf.push(0x00);
    buf.extend_from_slice(&4u16.to_le_bytes());
    buf.extend_from_slice(&timestamp.to_le_bytes());
    buf.extend_from_slice(&pack_size.to_le_bytes());
    SvcMessage::from(RawSvcBytes(buf))
}

fn encode_wave_confirm(timestamp: u16, block_no: u8) -> SvcMessage {
    let mut buf = Vec::with_capacity(8);
    buf.push(SNDC_WAVECONFIRM);
    buf.push(0x00);
    buf.extend_from_slice(&4u16.to_le_bytes());
    buf.extend_from_slice(&timestamp.to_le_bytes());
    buf.push(block_no);
    buf.push(0x00); // bPad
    SvcMessage::from(RawSvcBytes(buf))
}

#[cfg(test)]
mod tests {
    use ironrdp::svc::StaticVirtualChannel;

    use super::*;

    fn decode_svc_messages(msgs: Vec<SvcMessage>) -> Vec<Vec<u8>> {
        msgs.into_iter()
            .map(|msg| {
                let chunks = StaticVirtualChannel::chunkify(vec![msg]).expect("chunkify");
                let mut out = Vec::new();
                for chunk in chunks {
                    let bytes = chunk.filled();
                    assert!(bytes.len() >= 8, "missing CHANNEL_PDU_HEADER");
                    out.extend_from_slice(&bytes[8..]);
                }
                out
            })
            .collect()
    }

    fn make_pcm_format(sample_rate: u32, channels: u16, bits: u16) -> AudioFormatEntry {
        let block_align = channels * (bits / 8);
        let avg_bytes_per_sec = sample_rate * u32::from(block_align);
        AudioFormatEntry {
            format_tag: WAVE_FORMAT_PCM,
            channels,
            samples_per_sec: sample_rate,
            avg_bytes_per_sec,
            block_align,
            bits_per_sample: bits,
            extra_data: Vec::new(),
        }
    }

    fn build_server_formats_pdu(version: u16, formats: &[AudioFormatEntry]) -> Vec<u8> {
        let formats_bytes: usize = formats.iter().map(AudioFormatEntry::encoded_len).sum();
        let body_len = 20 + formats_bytes;
        let mut buf = Vec::with_capacity(4 + body_len);
        buf.push(SNDC_FORMATS);
        buf.push(0);
        buf.extend_from_slice(&(body_len as u16).to_le_bytes());
        buf.extend_from_slice(&0u32.to_le_bytes()); // dwFlags
        buf.extend_from_slice(&0u32.to_le_bytes()); // dwVolume
        buf.extend_from_slice(&0u32.to_le_bytes()); // dwPitch
        buf.extend_from_slice(&0u16.to_le_bytes()); // wDGramPort
        buf.extend_from_slice(&(formats.len() as u16).to_le_bytes()); // wNumberOfFormats
        buf.push(0); // cLastBlockConfirmed
        buf.extend_from_slice(&version.to_le_bytes()); // wVersion
        buf.push(0); // bPad
        for fmt in formats {
            fmt.encode_into(&mut buf);
        }
        buf
    }

    #[test]
    fn formats_negotiates_pcm_and_sends_quality_mode_for_v6_plus() {
        let (tx, _rx) = mpsc::unbounded_channel();
        let mut svc = XaxaRdpsndSvc::new(tx);

        // Index 0: unsupported codec (ADPCM tag 0x0002) with extra bytes
        let adpcm = AudioFormatEntry {
            format_tag: 0x0002,
            channels: 2,
            samples_per_sec: 44_100,
            avg_bytes_per_sec: 44_100,
            block_align: 256,
            bits_per_sample: 4,
            extra_data: vec![0xAA, 0xBB, 0xCC, 0xDD],
        };
        // Index 1: 48 kHz stereo 16-bit PCM (supported)
        let pcm_48k = make_pcm_format(48_000, 2, 16);
        // Index 2: 44.1 kHz mono 16-bit PCM (supported)
        let pcm_44k = make_pcm_format(44_100, 1, 16);
        // Index 3: 8 kHz mono 16-bit PCM (unsupported sample rate)
        let pcm_8k = make_pcm_format(8_000, 1, 16);

        let pdu = build_server_formats_pdu(10, &[adpcm, pcm_48k, pcm_44k, pcm_8k]);
        let replies = decode_svc_messages(svc.process(&pdu).expect("process formats"));

        assert_eq!(replies.len(), 2, "expected ClientAudioFormat + QualityMode");
        assert_eq!(
            svc.server_formats.len(),
            4,
            "must preserve all server indices"
        );

        // Verify ClientAudioFormatPdu
        let cf = &replies[0];
        assert_eq!(cf[0], SNDC_FORMATS);
        let body_size = u16::from_le_bytes([cf[2], cf[3]]) as usize;
        assert_eq!(cf.len(), 4 + body_size);
        assert_eq!(body_size, 20 + 2 * 18);

        let flags = u32::from_le_bytes([cf[4], cf[5], cf[6], cf[7]]);
        assert_eq!(flags, TSSNDCAPS_ALIVE | TSSNDCAPS_VOLUME);
        let volume = u32::from_le_bytes([cf[8], cf[9], cf[10], cf[11]]);
        assert_eq!(volume, DEFAULT_VOLUME);
        let pitch = u32::from_le_bytes([cf[12], cf[13], cf[14], cf[15]]);
        assert_eq!(pitch, DEFAULT_PITCH);
        let num_formats = u16::from_le_bytes([cf[18], cf[19]]);
        assert_eq!(num_formats, 2);
        let negotiated_version = u16::from_le_bytes([cf[21], cf[22]]);
        assert_eq!(negotiated_version, 8, "version must be capped at 8");

        // Verify first matched format is 48 kHz stereo and second is 44.1 kHz mono
        let f0_rate = u32::from_le_bytes([cf[28], cf[29], cf[30], cf[31]]);
        let f1_rate = u32::from_le_bytes([cf[46], cf[47], cf[48], cf[49]]);
        assert_eq!(f0_rate, 48_000);
        assert_eq!(f1_rate, 44_100);

        // Verify QualityModePdu
        let qm = &replies[1];
        assert_eq!(qm, &[SNDC_QUALITYMODE, 0, 4, 0, 0x02, 0x00, 0x00, 0x00]);
    }

    #[test]
    fn filtered_formats_and_stereo_volume() {
        let (tx, mut rx) = mpsc::unbounded_channel();
        let mut svc = XaxaRdpsndSvc::new(tx);
        svc.process(&build_server_formats_pdu(
            8,
            &[make_pcm_format(8000, 1, 8), make_pcm_format(48000, 2, 16)],
        ))
        .unwrap();
        svc.process(&[SNDC_SETVOLUME, 0, 4, 0, 0, 0, 255, 255])
            .unwrap();
        svc.emit_pcm(0, vec![10, 0, 20, 0]);
        let pcm = rx.try_recv().unwrap();
        assert_eq!(
            (pcm.sample_rate, pcm.channels, pcm.pcm),
            (48000, 2, vec![0, 0, 20, 0])
        );
    }

    #[test]
    fn formats_v5_omits_quality_mode() {
        let (tx, _rx) = mpsc::unbounded_channel();
        let mut svc = XaxaRdpsndSvc::new(tx);

        let pdu = build_server_formats_pdu(5, &[make_pcm_format(44_100, 2, 16)]);
        let replies = decode_svc_messages(svc.process(&pdu).expect("process formats v5"));
        assert_eq!(replies.len(), 1, "v5 should not send QualityModePdu");
        assert_eq!(u16::from_le_bytes([replies[0][21], replies[0][22]]), 5);
    }

    #[test]
    fn training_echoes_timestamp_and_pack_size() {
        let (tx, _rx) = mpsc::unbounded_channel();
        let mut svc = XaxaRdpsndSvc::new(tx);

        // Training PDU with 1024-byte pack size
        let mut pdu = vec![SNDC_TRAINING, 0x00, 0x08, 0x00];
        pdu.extend_from_slice(&0x1234u16.to_le_bytes()); // wTimeStamp
        pdu.extend_from_slice(&0x0400u16.to_le_bytes()); // wPackSize
        pdu.extend_from_slice(&[0x55; 4]); // trailing training data

        let replies = decode_svc_messages(svc.process(&pdu).expect("process training"));
        assert_eq!(replies.len(), 1);
        assert_eq!(
            replies[0],
            vec![SNDC_TRAINING, 0x00, 0x04, 0x00, 0x34, 0x12, 0x00, 0x04]
        );
    }

    #[test]
    fn wave_info_plus_wave_reconstructs_pcm_and_confirms() {
        let (tx, mut rx) = mpsc::unbounded_channel();
        let mut svc = XaxaRdpsndSvc::new(tx);

        let formats = vec![
            make_pcm_format(44_100, 2, 16),
            make_pcm_format(48_000, 2, 16),
        ];
        let _ = svc
            .process(&build_server_formats_pdu(6, &formats))
            .expect("formats");

        // PDU 1: SNDC_WAVE (WaveInfo), format_no = 1 (48 kHz), block_no = 7
        let mut wave_info = vec![SNDC_WAVE, 0x00];
        wave_info.extend_from_slice(&18u16.to_le_bytes()); // BodySize includes following wave data
        wave_info.extend_from_slice(&0xABCDu16.to_le_bytes()); // wTimeStamp
        wave_info.extend_from_slice(&1u16.to_le_bytes()); // wFormatNo
        wave_info.push(7); // cBlockNo
        wave_info.extend_from_slice(&[0x00, 0x00, 0x00]); // bPad
        wave_info.extend_from_slice(&[0x11, 0x22, 0x33, 0x44]); // first 4 bytes of PCM

        let r1 = svc.process(&wave_info).expect("wave_info");
        assert!(r1.is_empty(), "WaveInfo alone must wait for Wave PDU");
        assert!(rx.try_recv().is_err());

        // PDU 2: Raw Wave PDU (4 bytes pad + remaining PCM)
        let wave_data = vec![0x00, 0x00, 0x00, 0x00, 0x55, 0x66, 0x77, 0x88, 0x99, 0xAA];
        let r2 = decode_svc_messages(svc.process(&wave_data).expect("wave_data"));

        assert_eq!(r2.len(), 1);
        assert_eq!(
            r2[0],
            vec![SNDC_WAVECONFIRM, 0x00, 0x04, 0x00, 0xCD, 0xAB, 7, 0x00]
        );

        let chunk = rx.try_recv().expect("audio chunk");
        assert_eq!(
            chunk,
            AudioChunk {
                sample_rate: 48_000,
                channels: 2,
                bits_per_sample: 16,
                pcm: vec![0x11, 0x22, 0x33, 0x44, 0x55, 0x66, 0x77, 0x88, 0x99, 0xAA],
            }
        );
    }

    #[test]
    fn wave2_decodes_pcm_and_confirms() {
        let (tx, mut rx) = mpsc::unbounded_channel();
        let mut svc = XaxaRdpsndSvc::new(tx);

        let formats = vec![make_pcm_format(22_050, 1, 16)];
        let _ = svc
            .process(&build_server_formats_pdu(8, &formats))
            .expect("formats");

        let pcm_payload = vec![0xDE, 0xAD, 0xBE, 0xEF, 0x01, 0x02];
        let body_size = (12 + pcm_payload.len()) as u16;
        let mut wave2 = vec![SNDC_WAVE2, 0x00];
        wave2.extend_from_slice(&body_size.to_le_bytes());
        wave2.extend_from_slice(&0x4321u16.to_le_bytes()); // wTimeStamp
        wave2.extend_from_slice(&0u16.to_le_bytes()); // wFormatNo
        wave2.push(42); // cBlockNo
        wave2.extend_from_slice(&[0x00, 0x00, 0x00]); // bPad
        wave2.extend_from_slice(&0x0001_0203u32.to_le_bytes()); // dwAudioTimeStamp
        wave2.extend_from_slice(&pcm_payload);

        let replies = decode_svc_messages(svc.process(&wave2).expect("wave2"));
        assert_eq!(replies.len(), 1);
        assert_eq!(
            replies[0],
            vec![SNDC_WAVECONFIRM, 0x00, 0x04, 0x00, 0x21, 0x43, 42, 0x00]
        );

        let chunk = rx.try_recv().expect("audio chunk");
        assert_eq!(
            chunk,
            AudioChunk {
                sample_rate: 22_050,
                channels: 1,
                bits_per_sample: 16,
                pcm: pcm_payload,
            }
        );
    }

    #[test]
    fn volume_pitch_close_and_cryptkey_do_not_break_subsequent_audio() {
        let (tx, mut rx) = mpsc::unbounded_channel();
        let mut svc = XaxaRdpsndSvc::new(tx);

        let _ = svc
            .process(&build_server_formats_pdu(
                8,
                &[make_pcm_format(48_000, 2, 16)],
            ))
            .expect("formats");

        // Send control PDUs that must be ignored cleanly
        let set_volume = vec![SNDC_SETVOLUME, 0, 4, 0, 0xFF, 0xFF, 0xFF, 0xFF];
        let set_pitch = vec![SNDC_SETPITCH, 0, 4, 0, 0x00, 0x00, 0x01, 0x00];
        let close = vec![SNDC_CLOSE, 0, 0, 0];
        let crypt_key = vec![SNDC_CRYPTKEY, 0, 4, 0, 1, 2, 3, 4];

        assert!(svc.process(&set_volume).expect("set_volume").is_empty());
        assert!(svc.process(&set_pitch).expect("set_pitch").is_empty());
        assert!(svc.process(&close).expect("close").is_empty());
        assert!(svc.process(&crypt_key).expect("crypt_key").is_empty());

        // Subsequent Wave2 must still decode and confirm
        let mut wave2 = vec![SNDC_WAVE2, 0, 16, 0];
        wave2.extend_from_slice(&100u16.to_le_bytes());
        wave2.extend_from_slice(&0u16.to_le_bytes());
        wave2.push(1);
        wave2.extend_from_slice(&[0, 0, 0]);
        wave2.extend_from_slice(&0u32.to_le_bytes());
        wave2.extend_from_slice(&[1, 2, 3, 4]);

        let r_w2 = decode_svc_messages(svc.process(&wave2).expect("wave2 after close"));
        assert_eq!(r_w2.len(), 1);
        assert_eq!(r_w2[0][0], SNDC_WAVECONFIRM);
        assert_eq!(rx.try_recv().expect("wave2 chunk").pcm, vec![1, 2, 3, 4]);

        // Subsequent WaveInfo + Wave must also still decode and confirm
        let mut wave_info = vec![SNDC_WAVE, 0, 16, 0];
        wave_info.extend_from_slice(&200u16.to_le_bytes());
        wave_info.extend_from_slice(&0u16.to_le_bytes());
        wave_info.push(2);
        wave_info.extend_from_slice(&[0, 0, 0]);
        wave_info.extend_from_slice(&[5, 6, 7, 8]);

        assert!(
            svc.process(&wave_info)
                .expect("wave_info after close")
                .is_empty()
        );
        let r_w1 =
            decode_svc_messages(svc.process(&[0, 0, 0, 0, 9, 10]).expect("wave after close"));
        assert_eq!(r_w1.len(), 1);
        assert_eq!(r_w1[0][0], SNDC_WAVECONFIRM);
        assert_eq!(
            rx.try_recv().expect("wave chunk").pcm,
            vec![5, 6, 7, 8, 9, 10]
        );
    }
}
