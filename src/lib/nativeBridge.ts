// Typed access to the Android Java bridge object exposed as
// `window.ThurayaMedia` by MainActivity. Every helper is a safe no-op on web,
// so callers never need platform checks of their own.

export type RingerMode = 'silent' | 'vibrate' | 'normal';
export type AudioRoute = 'earpiece' | 'speaker' | 'bluetooth';

export interface NativeTarget {
  kind: string; // 'message' | 'call-answer' | 'call-declined'
  chatId?: string;
  callId?: string;
}

export interface AudioRouteState {
  bluetoothAvailable: boolean;
  bluetoothConnected: boolean;
  speakerOn: boolean;
}

interface ThurayaMediaBridge {
  hasPermissions?: (needCamera: boolean) => boolean;
  requestPermissions?: (needCamera: boolean) => void;
  getRingerMode?: () => string;
  setAudioRoute?: (route: string) => void;
  getAudioRouteState?: () => string;
  startCallNotification?: (callerName: string, isVideo: boolean) => void;
  stopCallNotification?: () => void;
  setSessionToken?: (token: string) => void;
  clearSessionToken?: () => void;
  consumeNativeTarget?: () => string;
  getNativePushToken?: () => string;
  isIgnoringBatteryOptimizations?: () => boolean;
  requestIgnoreBatteryOptimizations?: () => void;
  canUseFullScreenIntent?: () => boolean;
  openFullScreenIntentSettings?: () => void;
  requestNotificationPermission?: () => void;
}

declare global {
  interface Window {
    ThurayaMedia?: ThurayaMediaBridge;
    __thurayaPushReceived?: (payload: Record<string, string>) => void;
    __thurayaNativeResume?: () => void;
    __thurayaPushToken?: (token: string) => void;
    __thurayaNotificationPermission?: (granted: boolean) => void;
  }
}

function bridge(): ThurayaMediaBridge | null {
  try {
    return window.ThurayaMedia ?? null;
  } catch {
    return null;
  }
}

export function isNativeBridgeAvailable(): boolean {
  return bridge() !== null;
}

export function nativeRingerMode(): RingerMode {
  try {
    const mode = bridge()?.getRingerMode?.();
    if (mode === 'silent' || mode === 'vibrate') return mode;
    return 'normal';
  } catch {
    return 'normal';
  }
}

export function nativeSetAudioRoute(route: AudioRoute): void {
  try {
    bridge()?.setAudioRoute?.(route);
  } catch {
    // Routing unavailable; WebRTC default device stays in charge.
  }
}

export function nativeGetAudioRouteState(): AudioRouteState {
  const fallback: AudioRouteState = { bluetoothAvailable: false, bluetoothConnected: false, speakerOn: false };
  try {
    const raw = bridge()?.getAudioRouteState?.();
    if (!raw) return fallback;
    const parsed = JSON.parse(raw) as Partial<AudioRouteState>;
    return {
      bluetoothAvailable: !!parsed.bluetoothAvailable,
      bluetoothConnected: !!parsed.bluetoothConnected,
      speakerOn: !!parsed.speakerOn,
    };
  } catch {
    return fallback;
  }
}

export function nativeStartCallNotification(callerName: string, isVideo: boolean): void {
  try {
    bridge()?.startCallNotification?.(callerName, isVideo);
  } catch {
    // Ongoing call notification is best-effort polish.
  }
}

export function nativeStopCallNotification(): void {
  try {
    bridge()?.stopCallNotification?.();
  } catch {
    // ignore
  }
}

export function nativeSyncSessionToken(token: string | null): void {
  try {
    const b = bridge();
    if (!b) return;
    if (token) b.setSessionToken?.(token);
    else b.clearSessionToken?.();
  } catch {
    // Native decline-from-lock-screen simply stays unavailable.
  }
}

export function nativeConsumeTarget(): NativeTarget | null {
  try {
    const raw = bridge()?.consumeNativeTarget?.();
    if (!raw) return null;
    const parsed = JSON.parse(raw) as NativeTarget;
    return parsed && typeof parsed.kind === 'string' ? parsed : null;
  } catch {
    return null;
  }
}

export function nativeGetPushToken(): string {
  try {
    return bridge()?.getNativePushToken?.() || '';
  } catch {
    return '';
  }
}

export function nativeIsIgnoringBatteryOptimizations(): boolean {
  try {
    return !!bridge()?.isIgnoringBatteryOptimizations?.();
  } catch {
    return false;
  }
}

export function nativeRequestIgnoreBatteryOptimizations(): void {
  try {
    bridge()?.requestIgnoreBatteryOptimizations?.();
  } catch {
    // User can still whitelist manually from system settings.
  }
}

export function nativeCanUseFullScreenIntent(): boolean {
  try {
    return !!bridge()?.canUseFullScreenIntent?.();
  } catch {
    return false;
  }
}

export function nativeOpenFullScreenIntentSettings(): void {
  try {
    bridge()?.openFullScreenIntentSettings?.();
  } catch {
    // ignore
  }
}

export function nativeRequestNotificationPermission(): Promise<boolean> {
  const b = bridge();
  if (!b?.requestNotificationPermission) {
    return Promise.resolve(typeof Notification !== 'undefined' && Notification.permission === 'granted');
  }
  return new Promise((resolve) => {
    let done = false;
    const finish = (granted: boolean) => {
      if (done) return;
      done = true;
      resolve(granted);
    };
    window.__thurayaNotificationPermission = finish;
    try {
      b.requestNotificationPermission!();
    } catch {
      finish(false);
      return;
    }
    window.setTimeout(() => finish(false), 20000);
  });
}
