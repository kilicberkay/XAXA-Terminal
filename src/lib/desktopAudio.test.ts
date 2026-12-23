// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DesktopAudioPlayer } from "./desktopAudio";
import { decodeVncFrame } from "./vncKeys";

interface MockBuffer {
  numberOfChannels: number;
  length: number;
  sampleRate: number;
  duration: number;
  channels: Float32Array[];
  getChannelData: (ch: number) => Float32Array;
}

interface MockSource {
  buffer: MockBuffer | null;
  connect: ReturnType<typeof vi.fn>;
  start: ReturnType<typeof vi.fn>;
}

interface MockGainNode {
  gain: { value: number };
  connect: ReturnType<typeof vi.fn>;
}

interface MockAudioContext {
  state: AudioContextState;
  currentTime: number;
  destination: object;
  gainNode: MockGainNode;
  sources: MockSource[];
  buffers: MockBuffer[];
  createGain: ReturnType<typeof vi.fn>;
  createBuffer: ReturnType<typeof vi.fn>;
  createBufferSource: ReturnType<typeof vi.fn>;
  resume: ReturnType<typeof vi.fn>;
  close: ReturnType<typeof vi.fn>;
}

let mockCtxInstances: MockAudioContext[] = [];
let initialState: AudioContextState = "running";

function createMockAudioContextClass() {
  return class FakeAudioContext {
    state: AudioContextState = initialState;
    currentTime = 0;
    destination = {};
    gainNode: MockGainNode;
    sources: MockSource[] = [];
    buffers: MockBuffer[] = [];

    createGain = vi.fn(() => this.gainNode);
    createBuffer = vi.fn((channels: number, length: number, sampleRate: number): MockBuffer => {
      const chArrays = Array.from({ length: channels }, () => new Float32Array(length));
      const buf: MockBuffer = {
        numberOfChannels: channels,
        length,
        sampleRate,
        duration: length / sampleRate,
        channels: chArrays,
        getChannelData: (ch: number) => chArrays[ch],
      };
      this.buffers.push(buf);
      return buf;
    });
    createBufferSource = vi.fn((): MockSource => {
      const src: MockSource = {
        buffer: null,
        connect: vi.fn(),
        start: vi.fn(),
      };
      this.sources.push(src);
      return src;
    });
    resume = vi.fn(async () => {
      this.state = "running";
    });
    close = vi.fn(async () => {
      this.state = "closed";
    });

    constructor() {
      this.gainNode = {
        gain: { value: 1 },
        connect: vi.fn(),
      };
      mockCtxInstances.push(this as unknown as MockAudioContext);
    }
  };
}

function makeStereoPcm16(samples: [number, number][]): Uint8Array {
  const buf = new ArrayBuffer(samples.length * 4);
  const view = new DataView(buf);
  samples.forEach(([l, r], i) => {
    view.setInt16(i * 4, l, true);
    view.setInt16(i * 4 + 2, r, true);
  });
  return new Uint8Array(buf);
}

describe("DesktopAudioPlayer", () => {
  beforeEach(() => {
    mockCtxInstances = [];
    initialState = "running";
    vi.stubGlobal("AudioContext", createMockAudioContextClass());
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("decodes stereo 16-bit LE PCM samples accurately including unaligned byteOffset", () => {
    const player = new DesktopAudioPlayer();
    const raw = makeStereoPcm16([
      [-32768, 0],
      [16384, -16384],
    ]);
    // Wrap with an odd byteOffset (1) to verify unaligned Uint8Array views work
    const padded = new Uint8Array(raw.byteLength + 1);
    padded.set(raw, 1);
    const unaligned = padded.subarray(1);

    player.enqueue(48000, 2, 16, unaligned);

    expect(mockCtxInstances).toHaveLength(1);
    const ctx = mockCtxInstances[0];
    expect(ctx.buffers).toHaveLength(1);
    const buf = ctx.buffers[0];
    expect(buf.numberOfChannels).toBe(2);
    expect(buf.length).toBe(2);
    expect(buf.sampleRate).toBe(48000);

    expect(buf.channels[0][0]).toBe(-1);
    expect(buf.channels[1][0]).toBe(0);
    expect(buf.channels[0][1]).toBe(0.5);
    expect(buf.channels[1][1]).toBe(-0.5);
  });

  it("schedules gapless playback by incrementing start time by buffer duration", () => {
    const player = new DesktopAudioPlayer();
    // 480 frames at 48000 Hz = 0.01s per packet
    const samples: [number, number][] = Array.from({ length: 480 }, () => [0, 0]);
    const pcm = makeStereoPcm16(samples);

    player.enqueue(48000, 2, 16, pcm);
    player.enqueue(48000, 2, 16, pcm);
    player.enqueue(48000, 2, 16, pcm);

    const ctx = mockCtxInstances[0];
    expect(ctx.sources).toHaveLength(3);

    const lead = DesktopAudioPlayer.TARGET_LEAD_SEC;
    const dur = 480 / 48000;
    expect(ctx.sources[0].start).toHaveBeenCalledWith(lead);
    expect(ctx.sources[1].start.mock.calls[0][0]).toBeCloseTo(lead + dur, 6);
    expect(ctx.sources[2].start.mock.calls[0][0]).toBeCloseTo(lead + dur * 2, 6);
  });

  it("drops incoming PCM when muted and updates gain on setMuted/setVolume", () => {
    const player = new DesktopAudioPlayer();
    const pcm = makeStereoPcm16([[16384, 16384]]);

    expect(player.isMuted()).toBe(false);
    player.enqueue(48000, 2, 16, pcm);
    const ctx = mockCtxInstances[0];
    expect(ctx.sources).toHaveLength(1);
    expect(ctx.gainNode.gain.value).toBe(1);

    player.setVolume(0.6);
    expect(ctx.gainNode.gain.value).toBe(0.6);

    player.setMuted(true);
    expect(player.isMuted()).toBe(true);
    expect(ctx.gainNode.gain.value).toBe(0);

    player.enqueue(48000, 2, 16, pcm);
    expect(ctx.sources).toHaveLength(1); // dropped while muted

    player.setMuted(false);
    expect(player.isMuted()).toBe(false);
    expect(ctx.gainNode.gain.value).toBe(0.6);

    player.enqueue(48000, 2, 16, pcm);
    expect(ctx.sources).toHaveLength(2);
  });

  it("unlock() resumes the AudioContext the first sound created, and close() closes it cleanly", () => {
    initialState = "suspended";
    const player = new DesktopAudioPlayer();

    player.unlock();
    expect(mockCtxInstances).toHaveLength(0);
    player.enqueue(48000, 2, 16, makeStereoPcm16([[16384, 16384]]));
    player.unlock();
    expect(mockCtxInstances).toHaveLength(1);
    const ctx = mockCtxInstances[0];
    expect(ctx.resume).toHaveBeenCalledTimes(1);

    player.close();
    expect(ctx.close).toHaveBeenCalledTimes(1);
    expect(ctx.state).toBe("closed");

    // Calling close() again is a safe no-op
    player.close();
    expect(ctx.close).toHaveBeenCalledTimes(1);
  });

  it("ignores invalid bitsPerSample, invalid channels, or empty buffers", () => {
    const player = new DesktopAudioPlayer();
    const pcm = makeStereoPcm16([[16384, 16384]]);

    player.enqueue(48000, 2, 8, pcm);
    player.enqueue(48000, 2, 24, pcm);
    player.enqueue(48000, 0, 16, pcm);
    player.enqueue(48000, 3, 16, pcm);
    player.enqueue(0, 2, 16, pcm);
    player.enqueue(48000, 2, 16, new Uint8Array(0));
    player.enqueue(48000, 2, 16, new Uint8Array(3)); // less than 1 stereo frame (4 bytes)

    expect(mockCtxInstances).toHaveLength(0);
  });
});

describe("decodeVncFrame OP_AUDIO (op = 4)", () => {
  it("decodes a valid OP_AUDIO frame", () => {
    const frame = new Uint8Array(12);
    const view = new DataView(frame.buffer);
    view.setUint8(0, 4); // op
    view.setUint8(1, 2); // channels
    view.setUint8(2, 16); // bitsPerSample
    view.setUint32(4, 48000, true); // sampleRate
    frame.set([0x01, 0x02, 0x03, 0x04], 8);

    const decoded = decodeVncFrame(frame);
    expect(decoded).not.toBeNull();
    expect(decoded?.op).toBe(4);
    if (decoded?.op === 4) {
      expect(decoded.channels).toBe(2);
      expect(decoded.bitsPerSample).toBe(16);
      expect(decoded.sampleRate).toBe(48000);
      expect(Array.from(decoded.pcm)).toEqual([0x01, 0x02, 0x03, 0x04]);
    }
  });

  it("returns null for truncated OP_AUDIO frames (< 8 bytes)", () => {
    const truncated = new Uint8Array([4, 2, 16, 0, 0, 0, 0]);
    expect(decodeVncFrame(truncated)).toBeNull();
  });
});
