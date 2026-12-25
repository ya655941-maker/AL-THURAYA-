import { Capacitor } from '@capacitor/core';
import { PushNotifications, type ActionPerformed, type Token } from '@capacitor/push-notifications';
import { apiRequest } from '../utils/api';

// Native FCM push for the Android app. Delivers messages and incoming calls
// while the app is in the background or fully closed. The web/PWA build keeps
// its in-page notifications and does nothing here.

const TOKEN_KEY = 'thuraya_push_token';
let listenersReady = false;

// Builds without android/app/google-services.json have no Firebase app, and calling
// register() there crashes natively, so the release workflow sets this flag only
// when the Firebase config is bundled.
const FCM_BUNDLED = import.meta.env.VITE_FCM_ENABLED === 'true';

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
      id: 'thuraya_messages', name: 'الرسائل', description: 'رسائل جديدة', importance: 4, visibility: 0, sound: 'default', vibration: true,
    });
    await PushNotifications.createChannel({
      id: 'thuraya_calls', name: 'المكالمات', description: 'المكالمات الواردة', importance: 5, visibility: 1, sound: 'default', vibration: true,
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
      await PushNotifications.addListener('pushNotificationActionPerformed', (action: ActionPerformed) => {
        const data = (action.notification?.data || {}) as Record<string, string>;
        if (data.type === 'call') onOpen({ type: 'call', callId: data.callId, chatId: data.chatId || undefined });
        else if (data.chatId) onOpen({ type: 'message', chatId: data.chatId });
      });
    }
    await PushNotifications.register();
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
