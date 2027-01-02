import { nativeRingerMode } from './nativeBridge';
import type { RingerMode } from './nativeBridge';

// In-app sounds: a light send "pop", a soft receive chime, and a looping
// ringtone for calls. All respect the OS ringer mode (silent/vibrate on
// Android via the native bridge) and the user's sound preferences below.

const SEND_PREF_KEY = 'thuraya_sound_send';
const RECEIVE_PREF_KEY = 'thuraya_sound_receive';

export function getSoundPref(kind: 'send' | 'receive'): boolean {
  try {
    return window.localStorage.getItem(kind === 'send' ? SEND_PREF_KEY : RECEIVE_PREF_KEY) !== '0';
  } catch {
    return true;
  }
}

export function setSoundPref(kind: 'send' | 'receive', on: boolean): void {
  try {
    window.localStorage.setItem(kind === 'send' ? SEND_PREF_KEY : RECEIVE_PREF_KEY, on ? '1' : '0');
  } catch {
    // Storage unavailable: preference simply does not persist.
  }
}

let cachedMode: { mode: RingerMode; at: number } | null = null;

export function getRingerMode(): RingerMode {
  const now = Date.now();
  if (cachedMode && now - cachedMode.at < 30_000) return cachedMode.mode;
  const mode = nativeRingerMode();
  cachedMode = { mode, at: now };
  return mode;
}

function vibrate(pattern: number | number[]): void {
  try {
    navigator.vibrate?.(pattern);
  } catch {
    // Vibration unsupported (desktop browsers).
  }
}

function playFile(src: string, volume: number): void {
  try {
    const audio = new Audio(src);
    audio.volume = volume;
    void audio.play().catch(() => {});
  } catch {
    // Audio unavailable in this context.
  }
}

export function playSendSound(): void {
  if (!getSoundPref('send')) return;
  const mode = getRingerMode();
  if (mode === 'silent') return;
  if (mode === 'vibrate') {
    vibrate(35);
    return;
  }
  playFile('/sounds/send.wav', 0.6);
}

export function playReceiveSound(): void {
  if (!getSoundPref('receive')) return;
  const mode = getRingerMode();
  if (mode === 'silent') return;
  if (mode === 'vibrate') {
    vibrate(170);
    return;
  }
  playFile('/sounds/receive.wav', 0.75);
}

function startOscillatorRingtone(incoming: boolean): () => void {
  let ctx: AudioContext | null = null;
  let timer: number | null = null;
  try {
    ctx = new AudioContext();
    const burst = () => {
      if (!ctx) return;
      const t0 = ctx.currentTime;
      [incoming ? 440 : 415, incoming ? 480 : 455].forEach((freq) => {
        if (!ctx) return;
        const osc = ctx.createOscillator();
        const gain = ctx.createGain();
        osc.frequency.value = freq;
        gain.gain.setValueAtTime(0.0001, t0);
        gain.gain.exponentialRampToValueAtTime(incoming ? 0.16 : 0.09, t0 + 0.04);
        gain.gain.setValueAtTime(incoming ? 0.16 : 0.09, t0 + 1.7);
        gain.gain.exponentialRampToValueAtTime(0.0001, t0 + 1.9);
        osc.connect(gain);
        gain.connect(ctx.destination);
        osc.start(t0);
        osc.stop(t0 + 2);
      });
    };
    burst();
    timer = window.setInterval(burst, 4000);
  } catch {
    // AudioContext blocked before user gesture; visual ringing still shows.
  }
  return () => {
    if (timer) window.clearInterval(timer);
    ctx?.close().catch(() => {});
  };
}

/** Starts the looping ringtone; returns a stop function. */
export function startRingtone(incoming: boolean): () => void {
  let stopped = false;
  let stopOscillator: (() => void) | null = null;
  let audio: HTMLAudioElement | null = null;
  try {
    audio = new Audio('/sounds/ringtone.wav');
    audio.loop = true;
    audio.volume = incoming ? 0.9 : 0.5;
    void audio.play().catch(() => {
      if (!stopped && !stopOscillator) stopOscillator = startOscillatorRingtone(incoming);
    });
  } catch {
    stopOscillator = startOscillatorRingtone(incoming);
  }
  return () => {
    stopped = true;
    try {
      audio?.pause();
    } catch {
      // already released
    }
    stopOscillator?.();
  };
}
