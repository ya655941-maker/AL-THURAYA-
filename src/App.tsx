import React, { useCallback, useEffect, useRef, useState } from 'react';
import { App as CapacitorApp } from '@capacitor/app';
import {
  CircleDot,
  Globe,
  Lock,
  MessageSquare,
  Moon,
  PhoneCall,
  Settings,
  Shield,
  Sun,
  WifiOff,
} from 'lucide-react';
import { AdminConsole } from './components/AdminConsole';
import { AppLockGate } from './components/AppLockGate';
import { AuthScreen } from './components/AuthScreen';
import { AppUpdatePrompt } from './components/AppUpdatePrompt';
import { PublicHome } from './components/PublicHome';
import { AppLogo, BrandAvatar, PWAInstallButton } from './components/BrandMark';
import { CallOverlay, type ActiveCallSession } from './components/CallOverlay';
import { CallsView } from './components/CallsView';
import { ChatWorkspace } from './components/ChatWorkspace';
import { PeriodicPinModal } from './components/PeriodicPinModal';
import { SettingsView } from './components/SettingsView';
import { StatusView } from './components/StatusView';
import { useOnlineStatus } from './hooks/usePWAInstall';
import { t } from './i18n/translations';
import { initNativePush, initWebPush, unregisterNativePush } from './lib/push';
import { playReceiveSound } from './lib/sounds';
import { nativeConsumeTarget, nativeSyncSessionToken } from './lib/nativeBridge';
import type { ChatMessage, ChatSummary, Language, PeerUser, ThemeMode, TwoFaMethods, UserProfile } from './types';
import { apiRequest, getAuthToken, isNativeApkShell, resolveApiUrl, resolveWsOrigin, setAuthToken } from './utils/api';

type ActiveTab = 'chats' | 'statuses' | 'calls' | 'settings' | 'admin';

const WEB_APP_PATHS = new Set(['/web', '/app', '/browser']);

function getPublicRoute(): 'public-home' | 'app' {
  if (typeof window === 'undefined') return 'app';
  if (isNativeApkShell()) return 'app';
  const path = window.location.pathname.replace(/\/+$/, '') || '/';
  if (path === '/' || path === '/home' || path === '/landing') return 'public-home';
  if (WEB_APP_PATHS.has(path) || path.startsWith('/web/') || path.startsWith('/app/') || path.startsWith('/browser/')) {
    return 'app';
  }
  return 'app';
}

export default function App() {
  const isOnline = useOnlineStatus();

  const [booting, setBooting] = useState(true);
  const [user, setUser] = useState<UserProfile | null>(null);
  const [requires2FA, setRequires2FA] = useState(false);
  const [twoFaMethods, setTwoFaMethods] = useState<TwoFaMethods>({ pin: false, totp: false });
  const [hasRecoveryEmail, setHasRecoveryEmail] = useState(false);
  const [periodicPinDue, setPeriodicPinDue] = useState(false);

  const [lang, setLang] = useState<Language>(() => {
    const saved = localStorage.getItem('thuraya_lang');
    return saved === 'en' ? 'en' : 'ar';
  });
  const [theme, setTheme] = useState<ThemeMode>(() => {
    const saved = localStorage.getItem('thuraya_theme');
    return saved === 'light' ? 'light' : 'dark';
  });

  // App lock state (local device PIN hash & WebAuthn credential id)
  const [appLockHash, setAppLockHash] = useState<string | null>(() => localStorage.getItem('thuraya_app_lock_hash'));
  const [biometricCredId, setBiometricCredId] = useState<string | null>(() =>
    localStorage.getItem('thuraya_biometric_cred')
  );
  const [isAppLocked, setIsAppLocked] = useState<boolean>(() => !!localStorage.getItem('thuraya_app_lock_hash'));

  // Main app state
  const [activeTab, setActiveTab] = useState<ActiveTab>('chats');
  const [chats, setChats] = useState<ChatSummary[]>([]);
  const [activeChatId, setActiveChatId] = useState<string | null>(null);
  const [wsConnected, setWsConnected] = useState(false);
  const [realtimeTransport, setRealtimeTransport] = useState<'websocket' | 'sse' | null>(null);
  const [wsSyncTick, setWsSyncTick] = useState(0);
  const [typingMap, setTypingMap] = useState<Record<string, string[]>>({});
  const [recordingMap, setRecordingMap] = useState<Record<string, string[]>>({});

  // Real-time event streams
  const [incomingMessages, setIncomingMessages] = useState<ChatMessage[]>([]);
  const [editedMessages, setEditedMessages] = useState<Array<{ id: string; chatId: string; content: string; editedAt: number }>>([]);
  const [deletedMessages, setDeletedMessages] = useState<Array<{ id: string; chatId: string }>>([]);
  const [receiptUpdates, setReceiptUpdates] = useState<
    Array<{ messageId: string; chatId: string; userId: string; deliveredAt?: number; readAt?: number }>
  >([]);

  // Calls & notices
  const [activeCall, setActiveCall] = useState<ActiveCallSession | null>(null);
  const [wsSignalQueue, setWsSignalQueue] = useState<Array<{ event: string; payload: Record<string, unknown> }>>([]);
  const [callNotice, setCallNotice] = useState<string | null>(null);

  const wsRef = useRef<WebSocket | null>(null);
  const realtimeStreamRef = useRef<AbortController | null>(null);
  const sseActiveRef = useRef(false);
  const activeCallRef = useRef<ActiveCallSession | null>(null);
  activeCallRef.current = activeCall;
  const userRef = useRef<UserProfile | null>(null);
  userRef.current = user;
  const chatsRef = useRef<ChatSummary[]>([]);
  chatsRef.current = chats;
  const playedSoundIdsRef = useRef<Set<string>>(new Set());
  const activeChatIdRef = useRef<string | null>(null);
  activeChatIdRef.current = activeChatId;

  const showBrowserNotification = useCallback((title: string, body: string, tag: string) => {
    try {
      if (typeof window === 'undefined' || !('Notification' in window)) return;
      if (Notification.permission !== 'granted') return;
      new Notification(title, {
        body,
        tag,
        icon: '/pwa-192x192.png',
      });
    } catch {
      // Some WebViews restrict Notification constructor without SW
    }
  }, []);

  // Apply lang/dir and dark/light theme to <html>
  useEffect(() => {
    document.documentElement.lang = lang;
    document.documentElement.dir = lang === 'ar' ? 'rtl' : 'ltr';
    localStorage.setItem('thuraya_lang', lang);
  }, [lang]);

  useEffect(() => {
    if (theme === 'dark') {
      document.documentElement.classList.add('dark');
    } else {
      document.documentElement.classList.remove('dark');
    }
    localStorage.setItem('thuraya_theme', theme);
  }, [theme]);

  // Boot session check
  useEffect(() => {
    apiRequest<{
      authenticated: boolean;
      requires2FA: boolean;
      twoFaMethods?: TwoFaMethods;
      periodicPinDue?: boolean;
      user: UserProfile & { hasRecoveryEmail?: boolean };
    }>('/api/auth/me')
      .then((res) => {
        if (res.requires2FA) {
          setRequires2FA(true);
          setTwoFaMethods(res.twoFaMethods || { pin: true, totp: false, phoneCall: true });
          setHasRecoveryEmail(!!res.user.hasRecoveryEmail);
          setUser(null);
        } else {
          setUser(res.user);
          setRequires2FA(false);
          setPeriodicPinDue(!!res.periodicPinDue);
          if (res.user.language) setLang(res.user.language);
          if (res.user.theme) setTheme(res.user.theme);
        }
      })
      .catch(() => {
        setUser(null);
        setRequires2FA(false);
      })
      .finally(() => setBooting(false));
  }, []);

  const refreshChats = useCallback(async () => {
    if (!userRef.current) return;
    try {
      const res = await apiRequest<{ chats: ChatSummary[] }>('/api/chats');
      setChats(res.chats);
    } catch {
      // ignore transient error
    }
  }, []);

  // Surface a still-ringing call (e.g. answered from the native lock-screen
  // call UI while the socket was already connected and no replay was sent).
  const fetchPendingCallIntoUi = useCallback(async () => {
    if (activeCallRef.current) return;
    try {
      const res = await apiRequest<{
        pending: (Record<string, unknown> & { ice?: Array<Record<string, unknown>> }) | null;
      }>('/api/calls/pending');
      const pending = res.pending;
      if (!pending || !pending.callId) return;
      setActiveCall({
        callId: String(pending.callId),
        direction: 'incoming',
        callType: pending.callType === 'video' ? 'video' : 'audio',
        peerId: String(pending.callerId || ''),
        peerName: String(pending.callerName || ''),
        peerAvatar: String(pending.callerAvatar || ''),
        status: 'ringing',
        incomingOffer: (pending.offer as RTCSessionDescriptionInit) || undefined,
      });
      const ice = Array.isArray(pending.ice) ? pending.ice : [];
      if (ice.length > 0) {
        setWsSignalQueue((prev) => [...prev.slice(-300), ...ice.map((payload) => ({ event: 'call:ice', payload }))]);
      }
    } catch {
      // No pending call or transient failure: stay put quietly.
    }
  }, []);

  const consumeNativeTargetNow = useCallback(async () => {
    const target = nativeConsumeTarget();
    if (!target) return;
    if (target.kind === 'message' && target.chatId) {
      setActiveTab('chats');
      setActiveChatId(target.chatId);
    } else if (target.kind === 'call-answer') {
      setActiveTab('calls');
      await fetchPendingCallIntoUi();
    }
  }, [fetchPendingCallIntoUi]);

  // Register this device for FCM push (Android app only) once signed in.
  useEffect(() => {
    if (!user || requires2FA) return;
    void initNativePush((target) => {
      if (target.chatId) {
        setActiveTab('chats');
        setActiveChatId(target.chatId);
      } else if (target.type === 'call') {
        setActiveTab('calls');
        void fetchPendingCallIntoUi();
      }
    });
    void initWebPush();
    void consumeNativeTargetNow();
    nativeSyncSessionToken(getAuthToken());
  }, [user?.id, requires2FA, fetchPendingCallIntoUi, consumeNativeTargetNow]);

  // Foreground FCM deliveries (from the native messaging service) and
  // lock-screen call answers ground here; Web Push taps arrive via the
  // service-worker message channel.
  useEffect(() => {
    window.__thurayaPushReceived = (payload) => {
      if (payload.type !== 'message') return;
      const chatId = payload.chatId || '';
      const messageId = payload.messageId || '';
      if (!chatId || activeChatIdRef.current === chatId) return;
      if (userRef.current?.notif_messages !== 1) return;
      const chat = chatsRef.current.find((c) => c.id === chatId);
      if (chat && chat.mutedUntil > Date.now()) return;
      if (messageId) {
        if (playedSoundIdsRef.current.has(messageId)) return;
        playedSoundIdsRef.current.add(messageId);
        if (playedSoundIdsRef.current.size > 300) {
          playedSoundIdsRef.current.delete(playedSoundIdsRef.current.values().next().value as string);
        }
      }
      playReceiveSound();
    };
    window.__thurayaNativeResume = () => {
      void consumeNativeTargetNow();
    };
    const onSwMessage = (event: Event) => {
      const data = (event as MessageEvent).data as
        | { type?: string; data?: { type?: string; chatId?: string } }
        | undefined;
      if (data?.type !== 'thuraya-push-open' || !data.data) return;
      if (data.data.chatId) {
        setActiveTab('chats');
        setActiveChatId(data.data.chatId);
      } else if (data.data.type === 'call') {
        setActiveTab('calls');
        void fetchPendingCallIntoUi();
      }
    };
    navigator.serviceWorker?.addEventListener?.('message', onSwMessage as EventListener);
    return () => {
      navigator.serviceWorker?.removeEventListener?.('message', onSwMessage as EventListener);
    };
  }, [consumeNativeTargetNow, fetchPendingCallIntoUi]);

  // Web Push notification fallback: opened from a system notification click
  // with a chat deep link while no client was focused.
  useEffect(() => {
    if (!user) return;
    try {
      const params = new URLSearchParams(window.location.search);
      const chatId = params.get('chatId');
      if (chatId) {
        setActiveTab('chats');
        setActiveChatId(chatId);
        params.delete('chatId');
        const qs = params.toString();
        window.history.replaceState({}, '', `${window.location.pathname}${qs ? `?${qs}` : ''}`);
      } else if (params.get('open') === 'calls') {
        setActiveTab('calls');
      }
    } catch {
      // URL deep-link handling is best-effort.
    }
  }, [user?.id]);

  // Load chats when authenticated
  useEffect(() => {
    if (!user) return;
    refreshChats();
  }, [user?.id, refreshChats]);

  const sendWs = useCallback((event: string, payload: Record<string, unknown>) => {
    if (wsRef.current && wsRef.current.readyState === WebSocket.OPEN) {
      wsRef.current.send(JSON.stringify({ event, payload }));
      return;
    }
    if (sseActiveRef.current) {
      apiRequest('/api/realtime/event', { method: 'POST', body: { event, payload } }).catch(() => {});
    }
  }, []);

  // WebSocket lifecycle with auto-reconnect
  useEffect(() => {
    if (!user) {
      wsRef.current?.close();
      wsRef.current = null;
      setWsConnected(false);
      return;
    }

    let cancelled = false;
    let reconnectTimer: number | null = null;
    let sseRetryTimer: number | null = null;
    let fallbackStarted = false;
    let handleRealtimeRaw: ((rawData: string) => void) | null = null;

    // Fallback transport for hosting proxies that drop WebSocket upgrades.
    // Uses the same single-use ticket and the same event payloads as /ws.
    const startSse = async () => {
      if (cancelled || fallbackStarted) return;
      fallbackStarted = true;
      const controller = new AbortController();
      realtimeStreamRef.current = controller;
      try {
        const { ticket } = await apiRequest<{ ticket: string }>('/api/ws-ticket', { method: 'POST' });
        if (cancelled) return;
        const resp = await fetch(resolveApiUrl(`/api/realtime/stream?ticket=${encodeURIComponent(ticket)}`), {
          method: 'GET',
          headers: { Accept: 'text/event-stream', 'X-Requested-With': 'XMLHttpRequest' },
          credentials: 'include',
          cache: 'no-store',
          signal: controller.signal,
        });
        if (!resp.ok || !resp.body) throw new Error(`Realtime stream failed (${resp.status})`);
        sseActiveRef.current = true;
        if (!cancelled) {
          setRealtimeTransport('sse');
          setWsConnected(true);
          setWsSyncTick((n) => n + 1);
          refreshChats();
        }
        const reader = resp.body.getReader();
        const decoder = new TextDecoder();
        let buffer = '';
        while (!cancelled) {
          const { done, value } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });
          let boundary = buffer.indexOf('\n\n');
          while (boundary !== -1) {
            const block = buffer.slice(0, boundary);
            buffer = buffer.slice(boundary + 2);
            for (const line of block.split('\n')) {
              if (!line.startsWith('data:')) continue;
              const raw = line.slice(5).trim();
              if (raw && handleRealtimeRaw) handleRealtimeRaw(raw);
            }
            boundary = buffer.indexOf('\n\n');
          }
        }
        throw new Error('Realtime stream ended');
      } catch {
        // Retry is scheduled in finally.
      } finally {
        sseActiveRef.current = false;
        if (realtimeStreamRef.current === controller) realtimeStreamRef.current = null;
        fallbackStarted = false;
        if (!cancelled && userRef.current) {
          setWsConnected(false);
          setRealtimeTransport(null);
          sseRetryTimer = window.setTimeout(startSse, 4000);
        }
      }
    };

    const connect = async () => {
      try {
        const { ticket } = await apiRequest<{ ticket: string }>('/api/ws-ticket', { method: 'POST' });
        if (cancelled) return;
        const ws = new WebSocket(`${resolveWsOrigin()}/ws?ticket=${encodeURIComponent(ticket)}`);
        wsRef.current = ws;
        let opened = false;

        ws.onopen = () => {
          if (cancelled) {
            ws.close();
            return;
          }
          opened = true;
          setRealtimeTransport('websocket');
          setWsConnected(true);
          setWsSyncTick((n) => n + 1);
          refreshChats();
        };

        const handleSocketRaw = (rawData: string) => {
          try {
            const parsed = JSON.parse(rawData) as { event: string; payload: Record<string, unknown> };
            const { event, payload } = parsed;

            if (event === 'message:new') {
              const msg = payload as unknown as ChatMessage;
              setIncomingMessages((prev) => [...prev.slice(-80), msg]);
              if ((ws.readyState === WebSocket.OPEN || sseActiveRef.current) && msg.senderId !== userRef.current?.id) {
                sendWs('receipt:delivered', { messageId: msg.id });
                const viewingSame =
                  typeof document !== 'undefined' &&
                  document.visibilityState === 'visible' &&
                  activeChatIdRef.current === msg.chatId;
                if (!viewingSame && userRef.current?.notif_messages === 1) {
                  const preview = msg.isEncrypted
                    ? 'رسالة جديدة'
                    : msg.content || (msg.type !== 'text' ? 'مرفق جديد' : 'رسالة جديدة');
                  showBrowserNotification(msg.senderName || 'الثريا', preview, `msg-${msg.chatId}`);
                  const mutedChat = chatsRef.current.find((c) => c.id === msg.chatId);
                  if (!mutedChat || mutedChat.mutedUntil <= Date.now()) {
                    if (!playedSoundIdsRef.current.has(msg.id)) {
                      playedSoundIdsRef.current.add(msg.id);
                      if (playedSoundIdsRef.current.size > 300) {
                        playedSoundIdsRef.current.delete(playedSoundIdsRef.current.values().next().value as string);
                      }
                      playReceiveSound();
                    }
                  }
                }
              }
              refreshChats();
            } else if (event === 'message:edited') {
              setEditedMessages((prev) => [
                ...prev.slice(-30),
                payload as { id: string; chatId: string; content: string; editedAt: number },
              ]);
              refreshChats();
            } else if (event === 'message:deleted') {
              setDeletedMessages((prev) => [...prev.slice(-30), payload as { id: string; chatId: string }]);
              refreshChats();
            } else if (event === 'receipt:update') {
              setReceiptUpdates((prev) => [
                ...prev.slice(-60),
                payload as { messageId: string; chatId: string; userId: string; deliveredAt?: number; readAt?: number },
              ]);
            } else if (event === 'chat:created') {
              refreshChats();
            } else if (event === 'typing:start') {
              const chatId = String(payload.chatId || '');
              const uid = String(payload.userId || '');
              setTypingMap((prev) => ({
                ...prev,
                [chatId]: Array.from(new Set([...(prev[chatId] || []), uid])),
              }));
            } else if (event === 'typing:stop') {
              const chatId = String(payload.chatId || '');
              const uid = String(payload.userId || '');
              setTypingMap((prev) => ({
                ...prev,
                [chatId]: (prev[chatId] || []).filter((id) => id !== uid),
              }));
            } else if (event === 'recording:start') {
              const chatId = String(payload.chatId || '');
              const uid = String(payload.userId || '');
              setRecordingMap((prev) => ({
                ...prev,
                [chatId]: Array.from(new Set([...(prev[chatId] || []), uid])),
              }));
            } else if (event === 'recording:stop') {
              const chatId = String(payload.chatId || '');
              const uid = String(payload.userId || '');
              setRecordingMap((prev) => ({
                ...prev,
                [chatId]: (prev[chatId] || []).filter((id) => id !== uid),
              }));
            } else if (event === 'presence:update') {
              const uid = String(payload.userId || '');
              const online = !!payload.online;
              const lastSeenAt = Number(payload.lastSeenAt || Date.now());
              setChats((prev) =>
                prev.map((c) =>
                  c.peer?.id === uid ? { ...c, peer: { ...c.peer, isOnline: online, lastSeenAt } } : c
                )
              );
            } else if (event === 'call:created') {
              const cid = String(payload.callId || '');
              setActiveCall((prev) => (prev ? { ...prev, callId: cid } : null));
            } else if (event === 'call:incoming') {
              const callerName = String(payload.callerName || '');
              const callType = payload.callType === 'video' ? 'video' : 'audio';
              setActiveCall({
                callId: String(payload.callId || ''),
                direction: 'incoming',
                callType,
                peerId: String(payload.callerId || ''),
                peerName: callerName,
                peerAvatar: String(payload.callerAvatar || ''),
                status: 'ringing',
              });
              if (userRef.current?.notif_calls === 1) {
                showBrowserNotification(
                  callerName || 'الثريا',
                  callType === 'video' ? 'مكالمة فيديو واردة...' : 'مكالمة صوتية واردة...',
                  `call-${String(payload.callId || '')}`
                );
              }
            } else if (event === 'call:accept') {
              setActiveCall((prev) => (prev ? { ...prev, status: 'active' } : null));
            } else if (
              event === 'call:offer' ||
              event === 'call:answer' ||
              event === 'call:ice' ||
              event === 'call:decline' ||
              event === 'call:end'
            ) {
              if (event === 'call:offer' && activeCallRef.current?.direction === 'incoming') {
                setActiveCall((prev) =>
                  prev ? { ...prev, incomingOffer: payload.offer as RTCSessionDescriptionInit } : null
                );
              }
              setWsSignalQueue((prev) => [...prev.slice(-300), { event, payload }]);
            }
          } catch {
            // ignore
          }
        };
        handleRealtimeRaw = handleSocketRaw;
        ws.onmessage = (ev) => handleSocketRaw(ev.data);

        ws.onclose = () => {
          setWsConnected(false);
          if (cancelled) return;
          if (!opened) {
            setRealtimeTransport(null);
            startSse();
          } else if (userRef.current) {
            reconnectTimer = window.setTimeout(connect, 2500);
          }
        };
      } catch {
        if (!cancelled && userRef.current) {
          reconnectTimer = window.setTimeout(connect, 4000);
        }
      }
    };

    connect();

    return () => {
      cancelled = true;
      if (reconnectTimer) clearTimeout(reconnectTimer);
      if (sseRetryTimer) clearTimeout(sseRetryTimer);
      realtimeStreamRef.current?.abort();
      realtimeStreamRef.current = null;
      sseActiveRef.current = false;
      if (wsRef.current) {
        wsRef.current.onclose = null;
        wsRef.current.onmessage = null;
        wsRef.current.close();
        wsRef.current = null;
      }
    };
  }, [user?.id, refreshChats]);

  const handleToggleLang = () => {
    const next: Language = lang === 'ar' ? 'en' : 'ar';
    setLang(next);
    if (user) {
      apiRequest('/api/profile', { method: 'PATCH', body: { language: next } }).catch(() => {});
    }
  };

  const handleToggleTheme = () => {
    const next: ThemeMode = theme === 'dark' ? 'light' : 'dark';
    setTheme(next);
    if (user) {
      apiRequest('/api/profile', { method: 'PATCH', body: { theme: next } }).catch(() => {});
    }
  };

  const handleLogout = async () => {
    await unregisterNativePush();
    await apiRequest('/api/auth/logout', { method: 'POST' }).catch(() => {});
    setAuthToken(null);
    nativeSyncSessionToken(null);
    setUser(null);
    setRequires2FA(false);
    setChats([]);
    setActiveChatId(null);
  };

  // Android hardware back: close the open conversation, return from any tab,
  // then let the phone exit the app only from the main chats screen.
  useEffect(() => {
    let handle: { remove: () => Promise<void> } | null = null;
    let disposed = false;
    void CapacitorApp.addListener('backButton', ({ canGoBack }) => {
      if (activeCallRef.current) {
        setActiveCall(null);
        return;
      }
      if (activeChatId) {
        setActiveChatId(null);
        return;
      }
      if (activeTab !== 'chats') {
        setActiveTab('chats');
        return;
      }
      if (canGoBack) window.history.back();
      else void CapacitorApp.exitApp();
    }).then((listener) => {
      if (disposed) void listener.remove();
      else handle = listener;
    }).catch(() => {});
    return () => {
      disposed = true;
      if (handle) void handle.remove();
    };
  }, [activeChatId, activeTab]);

  const handleConfigureAppLock = (pinHash: string | null, bioCred: string | null) => {
    if (pinHash) {
      localStorage.setItem('thuraya_app_lock_hash', pinHash);
    } else {
      localStorage.removeItem('thuraya_app_lock_hash');
    }
    if (bioCred) {
      localStorage.setItem('thuraya_biometric_cred', bioCred);
    } else {
      localStorage.removeItem('thuraya_biometric_cred');
    }
    setAppLockHash(pinHash);
    setBiometricCredId(bioCred);
    setIsAppLocked(false);
  };

  const handleStartCall = (peer: PeerUser, chatId: string, callType: 'audio' | 'video') => {
    if ((!wsRef.current || wsRef.current.readyState !== WebSocket.OPEN) && !sseActiveRef.current) {
      setCallNotice(
        lang === 'ar'
          ? 'الاتصال الفوري غير متصل حالياً. تأكد من الإنترنت وأعد المحاولة.'
          : 'Live connection offline. Check internet and try again.'
      );
      window.setTimeout(() => setCallNotice(null), 3500);
      return;
    }
    setActiveCall({
      callId: '',
      direction: 'outgoing',
      callType,
      peerId: peer.id,
      peerName: peer.displayName,
      peerAvatar: peer.avatarUrl,
      status: 'ringing',
    });
    sendWs('call:invite', { calleeId: peer.id, chatId, callType });
  };

  const dict = t(lang);

  // Public website home (browser only): specs + download/QR cards. The actual
  // messenger lives on /web and still requires phone-app QR linking there.
  if (getPublicRoute() === 'public-home') {
    return (
      <PublicHome
        lang={lang}
        theme={theme}
        hasSession={!!user}
        onToggleLang={handleToggleLang}
        onToggleTheme={handleToggleTheme}
      />
    );
  }

  if (booting) {
    return (
      <div className="min-h-screen bg-[#0B1114] text-white flex flex-col items-center justify-center gap-4">
        <AppLogo className="w-16 h-16" />
        <div className="text-sm text-slate-400">{dict.appName} ...</div>
      </div>
    );
  }

  if (!user) {
    return (
      <>
        <AppUpdatePrompt lang={lang} />
        <AuthScreen
        lang={lang}
        theme={theme}
        initialRequires2FA={requires2FA}
        initialTwoFaMethods={twoFaMethods}
        initialHasRecoveryEmail={hasRecoveryEmail}
        onToggleLang={handleToggleLang}
        onToggleTheme={handleToggleTheme}
        onAuthenticated={(u) => {
          setUser(u);
          setRequires2FA(false);
          if (u.language) setLang(u.language);
          if (u.theme) setTheme(u.theme);
        }}
        />
      </>
    );
  }

  const totalUnread = chats.reduce((sum, c) => sum + (c.isArchived ? 0 : c.unreadCount), 0);

  return (
    <div className="h-screen w-screen overflow-hidden flex flex-col md:flex-row bg-[#F6F8F8] dark:bg-[#0B1114] text-slate-900 dark:text-slate-100">
      <AppUpdatePrompt lang={lang} />
      {isAppLocked && appLockHash && (
        <AppLockGate
          lang={lang}
          expectedPinHash={appLockHash}
          biometricCredentialId={biometricCredId}
          onUnlock={() => setIsAppLocked(false)}
        />
      )}

      {periodicPinDue && (
        <PeriodicPinModal
          lang={lang}
          hasPin={user.two_fa_enabled === 1}
          hasTotp={user.totp_enabled === 1}
          onConfirmed={() => setPeriodicPinDue(false)}
          onLater={() => setPeriodicPinDue(false)}
        />
      )}

      {activeCall && (
        <CallOverlay
          lang={lang}
          call={activeCall}
          wsSignalQueue={wsSignalQueue}
          onSendWs={sendWs}
          onAcceptIncoming={() => setActiveCall((prev) => (prev ? { ...prev, status: 'active' } : null))}
          onCloseCall={() => setActiveCall(null)}
        />
      )}

      {!isOnline && (
        <div className="fixed top-3 start-1/2 -translate-x-1/2 z-50 px-3.5 py-1.5 rounded-xl bg-amber-600 text-white text-xs font-medium flex items-center gap-2 shadow-lg">
          <WifiOff className="w-3.5 h-3.5" />
          <span>{lang === 'ar' ? 'وضع عدم الاتصال' : 'Offline Mode'}</span>
        </div>
      )}

      {callNotice && (
        <div className="fixed top-14 start-1/2 -translate-x-1/2 z-50 px-4 py-2 rounded-xl bg-red-600 text-white text-xs font-medium shadow-lg">
          {callNotice}
        </div>
      )}

      {/* Desktop Side Rail */}
      <nav className="hidden md:flex w-[76px] shrink-0 flex-col items-center justify-between py-4 bg-white dark:bg-[#121B20] border-e border-slate-200 dark:border-slate-800">
        <div className="flex flex-col items-center gap-4">
          <AppLogo className="w-11 h-11" />
          <div className="flex flex-col items-center gap-2 mt-2">
            {(
              [
                ['chats', MessageSquare, dict.chats, totalUnread],
                ['statuses', CircleDot, dict.statuses, 0],
                ['calls', PhoneCall, dict.calls, 0],
                ['settings', Settings, dict.settings, 0],
                ...(user.role === 'admin' ? ([['admin', Shield, dict.admin, 0]] as const) : []),
              ] as Array<[ActiveTab, React.ComponentType<{ className?: string }>, string, number]>
            ).map(([tabKey, Icon, label, badge]) => {
              const active = activeTab === tabKey;
              return (
                <button
                  key={tabKey}
                  type="button"
                  onClick={() => setActiveTab(tabKey)}
                  title={label}
                  className={`relative w-14 h-14 rounded-[20px] flex items-center justify-center transition-all ${
                    active
                      ? 'bg-[#0D5C54] text-white'
                      : 'text-slate-600 dark:text-slate-400 hover:bg-slate-100 dark:hover:bg-slate-800'
                  }`}
                >
                  <span className={`w-10 h-10 rounded-2xl flex items-center justify-center shadow-sm ${active ? 'bg-gradient-to-br from-[#D8B45D] to-[#9A7028] text-white' : 'bg-slate-100 dark:bg-[#1A262D] text-[#0D5C54] dark:text-[#D8B45D]'}`}><Icon className="w-6 h-6" /></span>
                  {badge > 0 && (
                    <span className="absolute -top-1 -end-1 min-w-[18px] h-[18px] px-1 rounded-full bg-[#B48A3E] text-white text-[10px] font-mono-tabular flex items-center justify-center">
                      {badge}
                    </span>
                  )}
                </button>
              );
            })}
          </div>
        </div>

        <div className="flex flex-col items-center gap-2">
          <div
            title={wsConnected ? (realtimeTransport === 'sse' ? 'Realtime Connected (SSE)' : 'WebSocket Connected') : 'Connecting...'}
            className={`w-2.5 h-2.5 rounded-full ${wsConnected ? 'bg-emerald-500' : 'bg-amber-500'}`}
          />
          {appLockHash && (
            <button
              type="button"
              onClick={() => setIsAppLocked(true)}
              title={lang === 'ar' ? 'قفل التطبيق' : 'Lock App'}
              className="w-11 h-11 rounded-xl flex items-center justify-center text-slate-600 dark:text-slate-400 hover:bg-slate-100 dark:hover:bg-slate-800"
            >
              <Lock className="w-4 h-4" />
            </button>
          )}
          <button
            type="button"
            onClick={handleToggleLang}
            title={lang === 'ar' ? 'English' : 'العربية'}
            className="w-11 h-11 rounded-xl flex items-center justify-center text-slate-600 dark:text-slate-400 hover:bg-slate-100 dark:hover:bg-slate-800"
          >
            <Globe className="w-4 h-4" />
          </button>
          <button
            type="button"
            onClick={handleToggleTheme}
            title="Theme"
            className="w-11 h-11 rounded-xl flex items-center justify-center text-slate-600 dark:text-slate-400 hover:bg-slate-100 dark:hover:bg-slate-800"
          >
            {theme === 'dark' ? <Sun className="w-4 h-4 text-[#D4AF63]" /> : <Moon className="w-4 h-4" />}
          </button>
          <button type="button" onClick={() => setActiveTab('settings')} className="mt-1">
            <BrandAvatar src={user.avatar_url} name={user.display_name} size="sm" />
          </button>
        </div>
      </nav>

      {/* Main Content Area */}
      <main className={`flex-1 flex flex-col min-w-0 min-h-0 md:pb-0 ${activeTab === 'chats' && activeChatId ? 'pb-0' : 'pb-[calc(4rem+env(safe-area-inset-bottom))]' }`}>
        {activeTab === 'chats' && (
          <ChatWorkspace
            lang={lang}
            currentUser={user}
            chats={chats}
            activeChatId={activeChatId}
            wsConnected={wsConnected}
            wsSyncTick={wsSyncTick}
            typingMap={typingMap}
            recordingMap={recordingMap}
            onSelectChat={setActiveChatId}
            onRefreshChats={refreshChats}
            onStartCall={handleStartCall}
            onSendWs={sendWs}
            incomingMessages={incomingMessages}
            editedMessages={editedMessages}
            deletedMessages={deletedMessages}
            receiptUpdates={receiptUpdates}
          />
        )}
        {activeTab === 'statuses' && <StatusView lang={lang} currentUser={user} />}
        {activeTab === 'calls' && (
          <CallsView lang={lang} currentUserId={user.id} onStartCall={handleStartCall} />
        )}
        {activeTab === 'settings' && (
          <SettingsView
            lang={lang}
            theme={theme}
            user={user}
            appLockEnabled={!!appLockHash}
            hasBiometricLock={!!biometricCredId}
            onConfigureAppLock={handleConfigureAppLock}
            onUserUpdated={setUser}
            onToggleLang={handleToggleLang}
            onToggleTheme={handleToggleTheme}
            onLogout={handleLogout}
            onTriggerPeriodicPin={() => setPeriodicPinDue(true)}
          />
        )}
        {activeTab === 'admin' && user.role === 'admin' && <AdminConsole lang={lang} />}
      </main>

      {/* Mobile Bottom Navigation Bar (<= 15% viewport height) */}
      {!(activeTab === 'chats' && activeChatId) && (
        <nav className="md:hidden fixed bottom-0 left-0 right-0 z-40 min-h-16 pb-[env(safe-area-inset-bottom)] bg-white/95 dark:bg-[#121B20]/95 backdrop-blur-md border-t border-slate-200 dark:border-slate-800 flex items-center justify-around px-2">
          {(
            [
              ['chats', MessageSquare, dict.chats, totalUnread],
              ['statuses', CircleDot, dict.statuses, 0],
              ['calls', PhoneCall, dict.calls, 0],
              ['settings', Settings, dict.settings, 0],
              ...(user.role === 'admin' ? ([['admin', Shield, dict.admin, 0]] as const) : []),
            ] as Array<[ActiveTab, React.ComponentType<{ className?: string }>, string, number]>
          ).map(([tabKey, Icon, label, badge]) => {
            const active = activeTab === tabKey;
            return (
              <button
                key={tabKey}
                type="button"
                onClick={() => setActiveTab(tabKey)}
                className={`relative min-h-[62px] min-w-[58px] flex flex-col items-center justify-center gap-1 text-[11px] font-extrabold ${
                  active ? 'text-[#0D5C54] dark:text-[#1F9D8B]' : 'text-slate-500 dark:text-slate-400'
                }`}
              >
                <span className={`w-10 h-10 rounded-2xl flex items-center justify-center shadow-sm ${active ? 'bg-gradient-to-br from-[#D8B45D] to-[#9A7028] text-white shadow-amber-900/20' : 'bg-slate-100 dark:bg-[#1A262D] text-[#0D5C54] dark:text-[#D8B45D]'}`}><Icon className="w-6 h-6" /></span>
                <span className="truncate max-w-[64px]">{label}</span>
                {badge > 0 && (
                  <span className="absolute top-1 end-2 min-w-[16px] h-4 px-1 rounded-full bg-[#B48A3E] text-white text-[10px] font-mono-tabular flex items-center justify-center">
                    {badge}
                  </span>
                )}
              </button>
            );
          })}
        </nav>
      )}
    </div>
  );
}
