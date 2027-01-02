import { Capacitor } from '@capacitor/core';
import { PushNotifications, type ActionPerformed, type Token } from '@capacitor/push-notifications';
import { apiRequest } from '../utils/api';
import { nativeGetPushToken } from './nativeBridge';

// Native FCM push for the Android app. Delivers messages and incoming calls
// while the app is in the background or fully closed. The web/PWA build keeps
// its in-page notifications and does nothing here.

const TOKEN_KEY = 'thuraya_push_token';
let listenersReady = false;

// Release builds bundle android/app/google-services.json, which initializes
// FirebaseApp for FCM. Registration is therefore attempted on every native
// build unless explicitly disabled with VITE_FCM_ENABLED=false.
const FCM_BUNDLED = import.meta.env.VITE_FCM_ENABLED !== 'false';

export function isNativePushAvailable(): boolean {
  return FCM_BUNDLED && Capacitor.isNativePlatform() && Capacitor.isPluginAvailable('PushNotifications');
}

export interface PushOpenTarget {
  type: 'message' | 'call';
  chatId?: string;
  callId?: string;
}

export async function initNativePush(onOpen: (target: PushOpenTarget) => void): Promise<void> {
  if (!isNativePushAvailable()) return;
  try {
    let perm = await PushNotifications.checkPermissions();
    if (perm.receive === 'prompt' || perm.receive === 'prompt-with-rationale') {
      perm = await PushNotifications.requestPermissions();
    }
    if (perm.receive !== 'granted') return;

    await PushNotifications.createChannel({
      id: 'thuraya_messages_v2', name: 'الرسائل', description: 'رسائل جديدة', importance: 4, visibility: 0, sound: 'thuraya_alert', vibration: true,
    });
    await PushNotifications.createChannel({
      id: 'thuraya_calls_v2', name: 'المكالمات', description: 'المكالمات الواردة', importance: 5, visibility: 1, sound: 'thuraya_ring', vibration: true,
    });
    await PushNotifications.createChannel({
      id: 'thuraya_statuses', name: 'الحالات', description: 'نشاط الحالات', importance: 3, visibility: 0,
    });

    if (!listenersReady) {
      listenersReady = true;
      await PushNotifications.addListener('registration', (token: Token) => {
        localStorage.setItem(TOKEN_KEY, token.value);
        apiRequest('/api/push/register', { method: 'POST', body: { token: token.value, platform: 'android' } }).catch(() => {});
      });
      await PushNotifications.addListener('registrationError', () => {
        console.warn('Push registration failed');
      });
      await PushNotifications.addListener('pushNotificationReceived', (notification) => {
        // Foreground delivery: surface a system-style notification when the
        // WebView is alive but the relevant chat is not on screen.
        try {
          if (typeof Notification !== 'undefined' && Notification.permission === 'granted') {
            new Notification(notification.title || 'الثريا', {
              body: notification.body || '',
              tag: notification.data?.chatId || notification.data?.callId || undefined,
            });
          }
        } catch {
          // Notification constructor unsupported in this WebView context.
        }
      });
      await PushNotifications.addListener('pushNotificationActionPerformed', (action: ActionPerformed) => {
        const data = (action.notification?.data || {}) as Record<string, string>;
        if (data.type === 'call') onOpen({ type: 'call', callId: data.callId, chatId: data.chatId || undefined });
        else if (data.chatId) onOpen({ type: 'message', chatId: data.chatId });
      });
    }
    await PushNotifications.register();
    // The native FCM service may have rotated the token while the app was
    // closed; reconcile with the token it stored natively.
    const nativeToken = nativeGetPushToken();
    if (nativeToken && nativeToken !== localStorage.getItem(TOKEN_KEY)) {
      localStorage.setItem(TOKEN_KEY, nativeToken);
      apiRequest('/api/push/register', { method: 'POST', body: { token: nativeToken, platform: 'android' } }).catch(() => {});
    }
  } catch {
    console.warn('Native push unavailable');
  }
}

export async function unregisterNativePush(): Promise<void> {
  const token = localStorage.getItem(TOKEN_KEY);
  if (!token) return;
  localStorage.removeItem(TOKEN_KEY);
  await apiRequest('/api/push/unregister', { method: 'POST', body: { token } }).catch(() => {});
  if (isNativePushAvailable()) {
    await PushNotifications.removeAllDeliveredNotifications().catch(() => {});
  }
}

export async function clearDeliveredNotifications(): Promise<void> {
  if (isNativePushAvailable()) await PushNotifications.removeAllDeliveredNotifications().catch(() => {});
}

function urlBase64ToUint8Array(base64String: string): Uint8Array {
  const padding = '='.repeat((4 - (base64String.length % 4)) % 4);
  const base64 = (base64String + padding).replace(/-/g, '+').replace(/_/g, '/');
  const raw = window.atob(base64);
  const output = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i++) output[i] = raw.charCodeAt(i);
  return output;
}

// Web/PWA fallback: subscribe this browser to Web Push (VAPID) so messages
// and calls notify even when the tab/app is closed. Only runs when the user
// has already granted notification permission (asked contextually in
// Settings), keeping permission requests progressive rather than on load.
export async function initWebPush(): Promise<boolean> {
  if (Capacitor.isNativePlatform()) return false;
  if (typeof window === 'undefined' || !('serviceWorker' in navigator) || !('PushManager' in window)) return false;
  if (typeof Notification === 'undefined' || Notification.permission !== 'granted') return false;
  try {
    const { publicKey } = await apiRequest<{ publicKey: string | null }>('/api/push/vapid-public-key');
    if (!publicKey) return false;
    const registration = await navigator.serviceWorker.ready;
    const existing = await registration.pushManager.getSubscription();
    if (existing) {
      await apiRequest('/api/push/web-subscribe', { method: 'POST', body: { subscription: existing.toJSON() } }).catch(() => {});
      return true;
    }
    const subscription = await registration.pushManager.subscribe({
      userVisibleOnly: true,
      applicationServerKey: urlBase64ToUint8Array(publicKey) as BufferSource,
    });
    await apiRequest('/api/push/web-subscribe', { method: 'POST', body: { subscription: subscription.toJSON() } });
    return true;
  } catch {
    return false;
  }
}
