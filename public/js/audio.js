/**
 * Synthesized game-show audio cues using Web Audio API.
 * Zero external files required — works offline on local Wi-Fi.
 */
class SoundEngine {
  constructor() {
    this.ctx = null;
    this.enabled = true;
  }

  _ensureContext() {
    if (!this.enabled) return null;
    if (!this.ctx) {
      const AudioCtx = window.AudioContext || window.webkitAudioContext;
      if (!AudioCtx) return null;
      this.ctx = new AudioCtx();
    }
    if (this.ctx.state === 'suspended') {
      this.ctx.resume().catch(() => {});
    }
    return this.ctx;
  }

  unlock() {
    this._ensureContext();
  }

  setEnabled(enabled) {
    this.enabled = Boolean(enabled);
  }

  _tone({ freq, endFreq, duration = 0.14, type = 'triangle', gain = 0.2, delay = 0 }) {
    const ctx = this._ensureContext();
    if (!ctx) return;

    const now = ctx.currentTime + delay;
    const osc = ctx.createOscillator();
    const amp = ctx.createGain();

    osc.type = type;
    osc.frequency.setValueAtTime(freq, now);
    if (endFreq) {
      osc.frequency.exponentialRampToValueAtTime(endFreq, now + duration);
    }

    amp.gain.setValueAtTime(0.0001, now);
    amp.gain.exponentialRampToValueAtTime(gain, now + 0.012);
    amp.gain.exponentialRampToValueAtTime(0.0001, now + duration);

    osc.connect(amp);
    amp.connect(ctx.destination);
    osc.start(now);
    osc.stop(now + duration + 0.02);
  }

  playCountdownTick() {
    this._tone({ freq: 520, duration: 0.11, type: 'sine', gain: 0.16 });
  }

  playArmed() {
    this._tone({ freq: 587.33, duration: 0.12, type: 'triangle', gain: 0.18, delay: 0 });
    this._tone({ freq: 880, duration: 0.22, type: 'triangle', gain: 0.22, delay: 0.08 });
  }

  playFirstBuzz() {
    // Crisp celebratory broadcast chord
    this._tone({ freq: 523.25, duration: 0.24, type: 'sawtooth', gain: 0.13, delay: 0 });
    this._tone({ freq: 659.25, duration: 0.28, type: 'triangle', gain: 0.18, delay: 0.04 });
    this._tone({ freq: 1046.5, duration: 0.34, type: 'triangle', gain: 0.18, delay: 0.08 });
  }

  playSecondaryBuzz() {
    this._tone({ freq: 620, endFreq: 740, duration: 0.12, type: 'triangle', gain: 0.14 });
  }

  playLock() {
    this._tone({ freq: 300, endFreq: 190, duration: 0.14, type: 'sine', gain: 0.14 });
  }
}

export const soundEngine = new SoundEngine();
