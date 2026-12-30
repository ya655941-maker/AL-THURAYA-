import React, { useCallback, useEffect, useRef, useState } from 'react';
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
import { AppLogo, BrandAvatar, PWAInstallButton } from './components/BrandMark';
import { CallOverlay, type ActiveCallSession } from './components/CallOverlay';
import { CallsView } from './components/CallsView';
import { ChatWorkspace } from './components/ChatWorkspace';
import { PeriodicPinModal } from './components/PeriodicPinModal';
import { SettingsView } from './components/SettingsView';
import { StatusView } from './components/StatusView';
import { useOnlineStatus } from './hooks/usePWAInstall';
import { t } from './i18n/translations';
import { signOutGoogleSafely } from './lib/firebase';
import { initNativePush, unregisterNativePush } from './lib/push';
import type { ChatMessage, ChatSummary, Language, PeerUser, ThemeMode, TwoFaMethods, UserProfile } from './types';
import { apiRequest, resolveApiUrl, resolveWsOrigin, setAuthToken } from './utils/api';
import { ensureUserE2EEKeypair } from './utils/e2ee';

type ActiveTab = 'chats' | 'statuses' | 'calls' | 'settings' | 'admin';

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
  const activeChatIdRef = useRef<string | null>(null);
  activeChatIdRef.current = activeChatId;
  const typingTimersRef = useRef<Map<string, number>>(new Map());

  useEffect(() => () => {
    for (const timer of typingTimersRef.current.values()) window.clearTimeout(timer);
    typingTimersRef.current.clear();
  }, []);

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
    }>('/api/auth/me', { timeoutMs: 10000 })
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

  // Register this device for FCM push (Android app only) once signed in.
  useEffect(() => {
    if (!user || requires2FA) return;
    void initNativePush((target) => {
      if (target.chatId) {
        setActiveTab('chats');
        setActiveChatId(target.chatId);
      } else if (target.type === 'call') {
        setActiveTab('calls');
      }
    });
  }, [user?.id, requires2FA]);

  // Ensure E2EE keys + load chats when authenticated
  useEffect(() => {
    if (!user) return;
    refreshChats();
    ensureUserE2EEKeypair(user.id)
      .then(async ({ publicKeyJwk }) => {
        if (user.public_key_jwk !== publicKeyJwk) {
          const updated = await apiRequest<{ user: UserProfile }>('/api/profile', {
            method: 'PATCH',
            body: { publicKeyJwk },
          });
          setUser(updated.user);
        }
      })
      .catch(() => {});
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
                    ? 'رسالة مشفرة جديدة'
                    : msg.content || (msg.type !== 'text' ? 'مرفق جديد' : 'رسالة جديدة');
                  showBrowserNotification(msg.senderName || 'الثريا', preview, `msg-${msg.chatId}`);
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
              if (chatId && uid) {
                const timerKey = `${chatId}:${uid}`;
                const previousTimer = typingTimersRef.current.get(timerKey);
                if (previousTimer) window.clearTimeout(previousTimer);
                setTypingMap((prev) => ({
                  ...prev,
                  [chatId]: Array.from(new Set([...(prev[chatId] || []), uid])),
                }));
                // Clear stale "typing..." indicators if a stop event is lost on a weak connection.
                const timer = window.setTimeout(() => {
                  setTypingMap((prev) => ({
                    ...prev,
                    [chatId]: (prev[chatId] || []).filter((id) => id !== uid),
                  }));
                  typingTimersRef.current.delete(timerKey);
                }, 5000);
                typingTimersRef.current.set(timerKey, timer);
              }
            } else if (event === 'typing:stop') {
              const chatId = String(payload.chatId || '');
              const uid = String(payload.userId || '');
              const timerKey = `${chatId}:${uid}`;
              const previousTimer = typingTimersRef.current.get(timerKey);
              if (previousTimer) window.clearTimeout(previousTimer);
              typingTimersRef.current.delete(timerKey);
              setTypingMap((prev) => ({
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
              setWsSignalQueue((prev) => [...prev.slice(-80), { event, payload }]);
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
    await signOutGoogleSafely().catch(() => {});
    setAuthToken(null);
    setUser(null);
    setRequires2FA(false);
    setChats([]);
    setActiveChatId(null);
  };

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
    );
  }

  // Dedicated admin URL: the server still authorizes every admin API request.
  if (window.location.pathname === '/admin') {
    if (user.role !== 'admin') {
      return (
        <div dir={lang === 'ar' ? 'rtl' : 'ltr'} className="min-h-screen bg-[#0B1114] text-white flex items-center justify-center p-6">
          <div className="max-w-sm w-full rounded-2xl bg-[#121B20] border border-slate-800 p-6 text-center space-y-4">
            <Shield className="w-10 h-10 mx-auto text-amber-400" />
            <h1 className="text-lg font-bold">{lang === 'ar' ? 'غير مصرح بالدخول' : 'Access denied'}</h1>
            <p className="text-sm text-slate-400">{lang === 'ar' ? 'هذه الصفحة مخصصة لمدير الثريا فقط.' : 'This page is reserved for the AL-THURAYA administrator.'}</p>
            <button type="button" onClick={() => window.location.assign('/')} className="min-h-[44px] px-5 rounded-xl bg-[#0D5C54] text-white text-sm font-semibold">
              {lang === 'ar' ? 'العودة للتطبيق' : 'Return to app'}
            </button>
          </div>
        </div>
      );
    }
    return (
      <div dir={lang === 'ar' ? 'rtl' : 'ltr'} className="min-h-screen bg-[#F6F8F8] dark:bg-[#0B1114] text-slate-900 dark:text-slate-100 flex flex-col">
        <header className="min-h-16 shrink-0 flex items-center justify-between gap-3 px-4 sm:px-6 border-b border-slate-200 dark:border-slate-800 bg-white dark:bg-[#121B20]">
          <div className="flex items-center gap-3">
            <AppLogo className="w-9 h-9" />
            <div>
              <h1 className="font-bold">{lang === 'ar' ? 'إدارة الثريا' : 'AL-THURAYA Admin'}</h1>
              <p className="text-xs text-slate-500">{lang === 'ar' ? 'لوحة تحكم المدير' : 'Administrator dashboard'}</p>
            </div>
          </div>
          <button type="button" onClick={() => window.location.assign('/')} className="min-h-[44px] px-4 rounded-xl border border-slate-300 dark:border-slate-700 text-sm font-medium">
            {lang === 'ar' ? 'العودة للتطبيق' : 'Back to app'}
          </button>
        </header>
        <AdminConsole lang={lang} />
      </div>
    );
  }

  const totalUnread = chats.reduce((sum, c) => sum + (c.isArchived ? 0 : c.unreadCount), 0);

  return (
    <div className="h-[100dvh] w-screen overflow-hidden flex flex-col md:flex-row bg-[#F6F8F8] dark:bg-[#0B1114] text-slate-900 dark:text-slate-100">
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
                  className={`relative w-12 h-12 rounded-2xl flex items-center justify-center transition-colors ${
                    active
                      ? 'bg-[#0D5C54] text-white'
                      : 'text-slate-600 dark:text-slate-400 hover:bg-slate-100 dark:hover:bg-slate-800'
                  }`}
                >
                  <Icon className="w-5 h-5" />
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
      <main className={`flex-1 flex flex-col min-w-0 min-h-0 md:pb-0 ${activeTab === 'chats' && activeChatId ? 'pb-0' : 'pb-16'}`}>
        {activeTab === 'chats' && (
          <ChatWorkspace
            lang={lang}
            currentUser={user}
            chats={chats}
            activeChatId={activeChatId}
            wsConnected={wsConnected}
            wsSyncTick={wsSyncTick}
            typingMap={typingMap}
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
        <nav className="md:hidden fixed bottom-0 left-0 right-0 z-40 h-[calc(4rem+env(safe-area-inset-bottom))] pb-[env(safe-area-inset-bottom)] bg-white/95 dark:bg-[#121B20]/95 backdrop-blur-md border-t border-slate-200 dark:border-slate-800 flex items-center justify-around px-2">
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
                className={`relative min-h-[44px] min-w-[54px] flex flex-col items-center justify-center gap-0.5 text-[11px] font-medium ${
                  active ? 'text-[#0D5C54] dark:text-[#1F9D8B]' : 'text-slate-500 dark:text-slate-400'
                }`}
              >
                <Icon className="w-5 h-5" />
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
