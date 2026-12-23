// Web Audio API PCM player for remote desktop audio (OP_AUDIO frames).

export class DesktopAudioPlayer {
  static readonly TARGET_LEAD_SEC = 0.04;
  static readonly MAX_QUEUE_SEC = 0.25;

  private ctx: AudioContext | null = null;
  private gain: GainNode | null = null;
  private nextTime = 0;
  private muted = false;
  private volume = 1;

  private ensureContext(): AudioContext | null {
    if (this.ctx) return this.ctx;
    const Ctor =
      globalThis.AudioContext ??
      (globalThis as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
    if (!Ctor) return null;

    const ctx = new Ctor();
    const gain = ctx.createGain();
    gain.gain.value = this.muted ? 0 : this.volume;
    gain.connect(ctx.destination);

    this.ctx = ctx;
    this.gain = gain;
    this.nextTime = 0;
    return ctx;
  }

  /**
   * Resumes a suspended AudioContext (call from a user gesture). The first sound creates the context, not this: a
   * running one costs processor time also in silence, and most sessions play their sound outside the web view.
   */
  unlock(): void {
    const ctx = this.ctx;
    if (ctx && ctx.state === "suspended") {
      Promise.resolve(ctx.resume()).catch(() => {});
    }
  }

  setMuted(muted: boolean): void {
    this.muted = muted;
    if (this.gain) {
      this.gain.gain.value = muted ? 0 : this.volume;
    }
    if (muted) {
      this.nextTime = 0;
    }
  }

  isMuted(): boolean {
    return this.muted;
  }

  setVolume(volume: number): void {
    this.volume = Math.max(0, Math.min(1, Number.isFinite(volume) ? volume : 1));
    if (this.gain && !this.muted) {
      this.gain.gain.value = this.volume;
    }
  }

  /** Decodes signed 16-bit little-endian PCM and schedules gapless playback. */
  enqueue(sampleRate: number, channels: number, bitsPerSample: number, pcm: Uint8Array): void {
    if (this.muted) return;
    if (bitsPerSample !== 16) return;
    if (channels < 1 || channels > 2) return;
    if (!Number.isFinite(sampleRate) || sampleRate <= 0) return;

    const bytesPerFrame = channels * 2;
    const frameCount = Math.floor(pcm.byteLength / bytesPerFrame);
    if (frameCount <= 0) return;

    const ctx = this.ensureContext();
    if (!ctx || !this.gain) return;

    const now = ctx.currentTime;
    if (this.nextTime - now > DesktopAudioPlayer.MAX_QUEUE_SEC) {
      return;
    }

    const buffer = ctx.createBuffer(channels, frameCount, sampleRate);
    // DataView handles arbitrary (including unaligned) pcm.byteOffset and little-endian byte order.
    const view = new DataView(pcm.buffer, pcm.byteOffset, frameCount * bytesPerFrame);

    if (channels === 1) {
      const ch0 = buffer.getChannelData(0);
      for (let i = 0; i < frameCount; i++) {
        ch0[i] = view.getInt16(i * 2, true) / 32768;
      }
    } else {
      const ch0 = buffer.getChannelData(0);
      const ch1 = buffer.getChannelData(1);
      for (let i = 0; i < frameCount; i++) {
        const offset = i * 4;
        ch0[i] = view.getInt16(offset, true) / 32768;
        ch1[i] = view.getInt16(offset + 2, true) / 32768;
      }
    }

    if (this.nextTime <= now) {
      this.nextTime = now + DesktopAudioPlayer.TARGET_LEAD_SEC;
    }

    const source = ctx.createBufferSource();
    source.buffer = buffer;
    source.connect(this.gain);
    source.start(this.nextTime);
    this.nextTime += buffer.duration;
  }

  /** Cleanly closes the AudioContext and resets player state. */
  close(): void {
    const ctx = this.ctx;
    this.ctx = null;
    this.gain = null;
    this.nextTime = 0;
    if (ctx && ctx.state !== "closed") {
      Promise.resolve(ctx.close()).catch(() => {});
    }
  }
}
