import React, { useEffect, useRef, useState } from 'react';
import { Bluetooth, Mic, MicOff, Phone, PhoneOff, RefreshCw, Smartphone, Video, VideoOff, Volume2 } from 'lucide-react';
import { startRingtone } from '../lib/sounds';
import {
  nativeGetAudioRouteState,
  nativeSetAudioRoute,
  nativeStartCallNotification,
  nativeStopCallNotification,
  type AudioRoute,
} from '../lib/nativeBridge';
import type { Language } from '../types';
import { BrandAvatar } from './BrandMark';
import { apiRequest } from '../utils/api';

/**
 * Opus HD for voice/video: force useinbandfec + usedtx + 64kbps mono so both
 * peers agree on a wideband, resilient audio profile (guide recommendation).
 */
function applyOpusHd(desc: RTCSessionDescriptionInit): RTCSessionDescriptionInit {
  if (!desc.sdp) return desc;
  let sdp = desc.sdp;
  const match = sdp.match(/a=rtpmap:(\d+) opus\/48000\/2/i);
  if (match) {
    const pt = match[1];
    const fmtpRe = new RegExp(`a=fmtp:${pt} [^\r\n]*`);
    if (fmtpRe.test(sdp)) {
      sdp = sdp.replace(fmtpRe, (line) => {
        let out = line;
        if (!out.includes('useinbandfec=')) out += ';useinbandfec=1';
        if (!out.includes('usedtx=')) out += ';usedtx=1';
        if (!out.includes('maxaveragebitrate=')) out += ';maxaveragebitrate=64000';
        if (!out.includes('stereo=')) out += ';stereo=0';
        return out;
      });
    } else {
      const rtpRe = new RegExp(`(a=rtpmap:${pt} opus\/48000\/2\r?\n)`);
      sdp = sdp.replace(rtpRe, `$1a=fmtp:${pt} useinbandfec=1;usedtx=1;maxaveragebitrate=64000;stereo=0\r\n`);
    }
  }
  return { ...desc, sdp };
}

export interface ActiveCallSession {
  callId: string;
  direction: 'outgoing' | 'incoming';
  callType: 'audio' | 'video';
  peerId: string;
  peerName: string;
  peerAvatar: string;
  status: 'ringing' | 'active';
  incomingOffer?: RTCSessionDescriptionInit;
}

interface CallOverlayProps {
  lang: Language;
  call: ActiveCallSession;
  wsSignalQueue: Array<{ event: string; payload: Record<string, unknown> }>;
  onSendWs: (event: string, payload: Record<string, unknown>) => void;
  onAcceptIncoming: () => void;
  onCloseCall: () => void;
}

interface MediaPermissionBridge {
  hasPermissions?: (needCamera: boolean) => boolean;
  requestPermissions?: (needCamera: boolean) => void;
}

export const CallOverlay: React.FC<CallOverlayProps> = ({
  lang,
  call,
  wsSignalQueue,
  onSendWs,
  onAcceptIncoming,
  onCloseCall,
}) => {
  const [micMuted, setMicMuted] = useState(false);
  const [camOff, setCamOff] = useState(call.callType === 'audio');
  const [elapsed, setElapsed] = useState(0);
  const [mediaError, setMediaError] = useState<string | null>(null);
  const [connState, setConnState] = useState<RTCPeerConnectionState>('new');
  const [endedFlash, setEndedFlash] = useState(false);
  const [showConnecting, setShowConnecting] = useState(true);
  const [iceState, setIceState] = useState<RTCIceConnectionState>('new');

  const pcRef = useRef<RTCPeerConnection | null>(null);
  const initPromiseRef = useRef<Promise<RTCPeerConnection> | null>(null);
  const localStreamRef = useRef<MediaStream | null>(null);
  const localVideoRef = useRef<HTMLVideoElement | null>(null);
  const remoteVideoRef = useRef<HTMLVideoElement | null>(null);
  const remoteAudioRef = useRef<HTMLAudioElement | null>(null);
  const pendingIceRef = useRef<RTCIceCandidateInit[]>([]);
  const processedEventsRef = useRef<WeakSet<object>>(new WeakSet());
  const acceptedRef = useRef(call.direction === 'outgoing' || call.status === 'active');
  const lastRestartRef = useRef(0);

  // Caller counts as accepted for answer purposes; callee flips on Accept tap.
  useEffect(() => {
    if (call.status === 'active' || call.direction === 'outgoing') acceptedRef.current = true;
  }, [call.status, call.direction]);

  const mediaPermissionText =
    lang === 'ar'
      ? 'تم رفض صلاحية الميكروفون أو الكاميرا. اسمح بالصلاحية من إعدادات الهاتف ثم أعد الاتصال.'
      : 'Microphone/camera permission was denied. Allow it in your phone settings, then call again.';

  const connectivityText =
    lang === 'ar'
      ? 'جارٍ توصيل الصوت والفيديو... قد يستغرق لحظات على شبكات الهاتف.'
      : 'Connecting audio and video... this can take a few seconds on mobile networks.';

  const connectionFailedText =
    lang === 'ar'
      ? 'تعذّر توصيل الوسائط عبر الشبكة. تحقق من الإنترنت ثم أعد المحاولة.'
      : 'Could not connect media over the network. Check your connection and retry.';

  const connectingText = lang === 'ar' ? 'جارٍ الاتصال…' : 'Connecting…';
  const reconnectingText = lang === 'ar' ? 'إعادة الاتصال…' : 'Reconnecting…';


  // Looping ringtone while ringing (custom audio file, oscillator fallback).
  useEffect(() => {
    if (call.status !== 'ringing') return;
    const stop = startRingtone(call.direction === 'incoming');
    return stop;
  }, [call.status, call.direction]);

  // Outgoing calls read "Connecting…" briefly, then "Ringing…".
  useEffect(() => {
    if (call.direction !== 'outgoing' || call.status !== 'ringing') return;
    setShowConnecting(true);
    const t = window.setTimeout(() => setShowConnecting(false), 1600);
    return () => window.clearTimeout(t);
  }, [call.direction, call.status, call.callId]);

  // Auto-end unanswered outgoing call after 45s
  useEffect(() => {
    if (call.direction !== 'outgoing' || call.status !== 'ringing') return;
    const timeout = window.setTimeout(() => {
      if (call.callId) {
        onSendWs('call:end', { callId: call.callId, targetUserId: call.peerId });
      }
      cleanupMedia();
      onCloseCall();
    }, 45_000);
    return () => window.clearTimeout(timeout);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [call.direction, call.status, call.callId, call.peerId]);

  // Timer when active
  useEffect(() => {
    if (call.status !== 'active') return;
    const id = window.setInterval(() => setElapsed((s) => s + 1), 1000);
    return () => window.clearInterval(id);
  }, [call.status]);

  const cleanupMedia = () => {
    pendingIceRef.current = [];
    localStreamRef.current?.getTracks().forEach((tr) => tr.stop());
    localStreamRef.current = null;
    pcRef.current?.close();
    pcRef.current = null;
    initPromiseRef.current = null;
    if (remoteVideoRef.current) remoteVideoRef.current.srcObject = null;
    if (remoteAudioRef.current) remoteAudioRef.current.srcObject = null;
  };

  const flushPendingIce = async (pc: RTCPeerConnection) => {
    if (!pc.remoteDescription) return;
    const queued = pendingIceRef.current.splice(0, pendingIceRef.current.length);
    for (const candidate of queued) {
      await pc.addIceCandidate(new RTCIceCandidate(candidate)).catch(() => {});
    }
  };

  // Android WebView may need an explicit runtime permission request before
  // getUserMedia is allowed. The native ThurayaMedia bridge (MainActivity)
  // shows the system dialog and reports back; browsers fall through safely.
  const ensureNativeMediaPermissions = async (needCamera: boolean): Promise<boolean> => {
    const bridge = (window as unknown as { ThurayaMedia?: MediaPermissionBridge }).ThurayaMedia;
    if (!bridge?.requestPermissions) return true;
    try {
      if (bridge.hasPermissions?.(needCamera)) return true;
    } catch {
      return true;
    }
    return new Promise<boolean>((resolve) => {
      const w = window as unknown as {
        __thurayaResolveMediaPermission?: (ok: boolean) => void;
      };
      let done = false;
      const finish = (ok: boolean) => {
        if (done) return;
        done = true;
        w.__thurayaResolveMediaPermission = undefined;
        resolve(ok);
      };
      w.__thurayaResolveMediaPermission = (ok: boolean) => finish(Boolean(ok));
      try {
        bridge.requestPermissions?.(needCamera);
      } catch {
        finish(false);
        return;
      }
      window.setTimeout(() => finish(false), 20_000);
    });
  };

  const attachRemoteStream = (stream: MediaStream) => {
    // Explicit play() is required: assigning srcObject alone does not reliably
    // start unmuted WebRTC media in Android WebView autoplay policies.
    if (remoteVideoRef.current) {
      remoteVideoRef.current.srcObject = stream;
      remoteVideoRef.current.play().catch(() => {});
    }
    if (remoteAudioRef.current) {
      remoteAudioRef.current.srcObject = stream;
      remoteAudioRef.current.play().catch(() => {});
    }
  };

  const maybeRestartIce = async (pc: RTCPeerConnection, force = false) => {
    const now = Date.now();
    if (!force && now - lastRestartRef.current < 6000) return;
    lastRestartRef.current = now;
    try {
      if (call.direction === 'outgoing') {
        const offer = await pc.createOffer({ iceRestart: true });
        await pc.setLocalDescription(applyOpusHd(offer));
        onSendWs('call:offer', {
          callId: call.callId,
          targetUserId: call.peerId,
          offer,
        });
      } else {
        // Callee re-gathers candidates; the caller re-offers on its own failure path.
        pc.restartIce();
      }
    } catch {
      // Restart is best-effort; the user-visible retry button can re-trigger it.
    }
  };

  // Shared initialization: concurrent callers (accept tap + signaling effect)
  // must await the SAME promise so an answer is never sent before the local
  // microphone/camera tracks have actually been added to the peer connection.
  const initPeerConnection = (): Promise<RTCPeerConnection> => {
    if (initPromiseRef.current) return initPromiseRef.current;
    initPromiseRef.current = (async () => {
      // TURN relay credentials come from the server so calls also connect on
      // mobile networks that block direct peer-to-peer traffic.
      let iceServers: RTCIceServer[] = [
        { urls: 'stun:stun.l.google.com:19302' },
        { urls: 'stun:stun1.l.google.com:19302' },
      ];
      let iceTransportPolicy: RTCIceTransportPolicy = 'all';
      try {
        const res = await apiRequest<{ iceServers: RTCIceServer[]; iceTransportPolicy?: RTCIceTransportPolicy }>('/api/rtc/ice-config');
        if (Array.isArray(res.iceServers) && res.iceServers.length > 0) iceServers = res.iceServers;
        if (res.iceTransportPolicy === 'relay' || res.iceTransportPolicy === 'all') iceTransportPolicy = res.iceTransportPolicy;
      } catch {
        try {
          const res2 = await apiRequest<{ iceServers: RTCIceServer[] }>('/api/rtc/ice-servers');
          if (Array.isArray(res2.iceServers) && res2.iceServers.length > 0) iceServers = res2.iceServers;
        } catch {
          // fall back to public STUN
        }
      }
      const pc = new RTCPeerConnection({ iceServers, iceTransportPolicy });
      pcRef.current = pc;

      pc.onicecandidate = (ev) => {
        if (ev.candidate && call.callId) {
          onSendWs('call:ice', {
            callId: call.callId,
            targetUserId: call.peerId,
            candidate: ev.candidate,
          });
        }
      };

      pc.ontrack = (ev) => {
        const stream = ev.streams[0] || new MediaStream([ev.track]);
        attachRemoteStream(stream);
      };

      pc.onconnectionstatechange = () => {
        setConnState(pc.connectionState);
        if (pc.connectionState === 'failed' || pc.connectionState === 'disconnected') {
          void maybeRestartIce(pc);
        }
      };

      pc.oniceconnectionstatechange = () => {
        setIceState(pc.iceConnectionState);
        if (pc.iceConnectionState === 'failed' || pc.iceConnectionState === 'disconnected') {
          void maybeRestartIce(pc);
        }
      };

      try {
        const granted = await ensureNativeMediaPermissions(call.callType === 'video');
        if (!granted) throw new Error('media-permission-denied');
        const stream = await navigator.mediaDevices.getUserMedia({
          audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
          video:
            call.callType === 'video'
              ? { facingMode: 'user', width: { ideal: 1280 }, height: { ideal: 720 } }
              : false,
        });
        localStreamRef.current = stream;
        if (localVideoRef.current) {
          localVideoRef.current.srcObject = stream;
        }
        stream.getTracks().forEach((track) => pc.addTrack(track, stream));
        return pc;
      } catch (err) {
        pc.close();
        if (pcRef.current === pc) pcRef.current = null;
        throw err;
      }
    })().catch((err) => {
      initPromiseRef.current = null;
      throw err;
    });
    return initPromiseRef.current;
  };

  const sendAnswerIfReady = async (pc: RTCPeerConnection) => {
    if (!acceptedRef.current || pc.signalingState !== 'have-remote-offer') return;
    const answer = await pc.createAnswer();
    await pc.setLocalDescription(applyOpusHd(answer));
    onSendWs('call:accept', { callId: call.callId, targetUserId: call.peerId });
    onSendWs('call:answer', { callId: call.callId, targetUserId: call.peerId, answer });
  };

  const reportInitError = (err: unknown) => {
    const message = err instanceof Error ? err.message : '';
    setMediaError(message === 'media-permission-denied' ? mediaPermissionText : lang === 'ar' ? 'تعذر بدء اتصال المكالمة' : 'Failed to start call connection');
  };

  // Start outgoing offer once callId exists
  useEffect(() => {
    if (call.direction === 'outgoing' && call.callId) {
      (async () => {
        try {
          const pc = await initPeerConnection();
          const offer = await pc.createOffer();
          await pc.setLocalDescription(applyOpusHd(offer));
          onSendWs('call:offer', {
            callId: call.callId,
            targetUserId: call.peerId,
            offer,
          });
        } catch (err) {
          reportInitError(err);
        }
      })();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [call.callId]);

  useEffect(() => {
    return () => cleanupMedia();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Process incoming WebRTC signaling events. Dedupe by event object identity:
  // the queue is a capped rolling array, so index-based cursors can silently
  // skip new events once the cap is reached (a cause of dead-media calls).
  useEffect(() => {
    for (const item of wsSignalQueue) {
      if (processedEventsRef.current.has(item)) continue;
      processedEventsRef.current.add(item);
      if (String(item.payload.callId || '') !== call.callId) continue;

      if (item.event === 'call:offer' && item.payload.offer) {
        void (async () => {
          const pc = await initPeerConnection();
          if (pc.signalingState === 'stable') {
            await pc.setRemoteDescription(new RTCSessionDescription(item.payload.offer as RTCSessionDescriptionInit));
            await flushPendingIce(pc);
            await sendAnswerIfReady(pc);
          }
        })().catch(() => {});
      } else if (item.event === 'call:answer' && item.payload.answer) {
        const pc = pcRef.current;
        if (pc && pc.signalingState === 'have-local-offer') {
          pc.setRemoteDescription(new RTCSessionDescription(item.payload.answer as RTCSessionDescriptionInit))
            .then(() => flushPendingIce(pc))
            .catch(() => {});
        }
      } else if (item.event === 'call:ice' && item.payload.candidate) {
        const candidate = item.payload.candidate as RTCIceCandidateInit;
        const pc = pcRef.current;
        if (pc && pc.remoteDescription) {
          pc.addIceCandidate(new RTCIceCandidate(candidate)).catch(() => {});
        } else {
          pendingIceRef.current.push(candidate);
        }
      } else if (item.event === 'call:decline' || item.event === 'call:end') {
        cleanupMedia();
        setEndedFlash(true);
        window.setTimeout(() => onCloseCall(), 1300);
      }
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [wsSignalQueue, call.callId]);

  const handleAccept = async () => {
    acceptedRef.current = true;
    onAcceptIncoming();
    try {
      const pc = await initPeerConnection();
      if (call.incomingOffer && pc.signalingState === 'stable') {
        await pc.setRemoteDescription(new RTCSessionDescription(call.incomingOffer));
        await flushPendingIce(pc);
      }
      if (pc.signalingState === 'have-remote-offer') {
        await sendAnswerIfReady(pc);
      } else if (!call.incomingOffer) {
        onSendWs('call:accept', { callId: call.callId, targetUserId: call.peerId });
      }
    } catch (err) {
      reportInitError(err);
    }
  };

  const handleDecline = () => {
    onSendWs('call:decline', { callId: call.callId, targetUserId: call.peerId });
    cleanupMedia();
    onCloseCall();
  };

  const handleEnd = () => {
    onSendWs('call:end', { callId: call.callId, targetUserId: call.peerId });
    cleanupMedia();
    onCloseCall();
  };

  const handleRetryIce = () => {
    const pc = pcRef.current;
    if (!pc) return;
    lastRestartRef.current = 0;
    void maybeRestartIce(pc, true);
  };

  const toggleMic = () => {
    const tracks = localStreamRef.current?.getAudioTracks() || [];
    tracks.forEach((tr) => (tr.enabled = micMuted));
    setMicMuted(!micMuted);
  };

  const toggleCam = () => {
    const tracks = localStreamRef.current?.getVideoTracks() || [];
    tracks.forEach((tr) => (tr.enabled = camOff));
    setCamOff(!camOff);
  };

  const [audioRoute, setAudioRoute] = useState<AudioRoute>('earpiece');
  const [btAvailable, setBtAvailable] = useState(false);
  const applyAudioRoute = (route: AudioRoute) => {
    setAudioRoute(route);
    nativeSetAudioRoute(route);
  };
  useEffect(() => {
    if (call.status !== 'active') return;
    const state = nativeGetAudioRouteState();
    setBtAvailable(state.bluetoothAvailable);
    applyAudioRoute(call.callType === 'video' ? 'speaker' : 'earpiece');
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [call.status, call.callId]);

  // Persistent notification while the call is live (Android), cleared after.
  useEffect(() => {
    if (call.status === 'active') {
      nativeStartCallNotification(call.peerName || 'الثريا', call.callType === 'video');
    } else {
      nativeStopCallNotification();
    }
    return () => nativeStopCallNotification();
  }, [call.status, call.peerName, call.callType]);

  // Keep the screen awake for the duration of an active call.
  useEffect(() => {
    if (call.status !== 'active') return;
    let lock: { release: () => Promise<void> } | null = null;
    try {
      (navigator as Navigator & { wakeLock?: { request: (t: string) => Promise<{ release: () => Promise<void> }> } }).wakeLock
        ?.request('screen')
        .then((l) => {
          lock = l;
        })
        .catch(() => {});
    } catch {
      // Wake lock unsupported here.
    }
    return () => {
      lock?.release().catch(() => {});
    };
  }, [call.status]);

  const cycleAudioRoute = () => {
    if (audioRoute === 'earpiece') applyAudioRoute('speaker');
    else if (audioRoute === 'speaker') applyAudioRoute(btAvailable ? 'bluetooth' : 'earpiece');
    else applyAudioRoute('earpiece');
  };

  const [facingMode, setFacingMode] = useState<'user' | 'environment'>('user');
  const flipCamera = async () => {
    const next = facingMode === 'user' ? 'environment' : 'user';
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: false, video: { facingMode: next } });
      const track = stream.getVideoTracks()[0];
      const sender = pcRef.current?.getSenders().find((s) => s.track?.kind === 'video');
      if (track && sender) {
        await sender.replaceTrack(track);
        setFacingMode(next);
        if (localVideoRef.current) localVideoRef.current.srcObject = stream;
        const local = localStreamRef.current;
        if (local) {
          local.getVideoTracks().forEach((t) => {
            if (t !== track) {
              local.removeTrack(t);
              t.stop();
            }
          });
          local.addTrack(track);
        }
      } else {
        track?.stop();
      }
    } catch {
      // Camera switch unavailable on this device; current camera stays.
    }
  };

  const mm = String(Math.floor(elapsed / 60)).padStart(2, '0');
  const ss = String(elapsed % 60).padStart(2, '0');
  const mediaConnected = connState === 'connected' || iceState === 'completed';
  const mediaFailed = connState === 'failed' || iceState === 'failed';

  return (
    <div className="fixed inset-0 z-50 bg-[#061619]/95 text-white flex flex-col items-center justify-between p-6">
      <div className="text-center space-y-2 mt-4">
        <div className="text-xs text-[#F3D999] font-medium">
          {call.callType === 'video'
            ? lang === 'ar'
              ? 'مكالمة فيديو'
              : 'Video Call'
            : lang === 'ar'
              ? 'مكالمة صوتية'
              : 'Voice Call'}
        </div>
        <h2 className="text-2xl font-bold">{call.peerName}</h2>
        <div className="text-sm text-slate-300 font-mono-tabular">
          {call.status === 'ringing'
            ? call.direction === 'incoming'
              ? lang === 'ar'
                ? 'مكالمة واردة...'
                : 'Incoming call...'
              : showConnecting
                ? connectingText
                : lang === 'ar'
                  ? 'جارٍ الرنين...'
                  : 'Ringing...'
            : `${mm}:${ss}`}
        </div>
        {mediaError && <div className="text-xs text-amber-300 max-w-sm">{mediaError}</div>}
        {call.status === 'active' && !mediaConnected && !mediaError && (
          <div className="text-xs text-slate-300 space-y-1">
            <div>{mediaFailed ? connectionFailedText : iceState === 'disconnected' || iceState === 'checking' ? reconnectingText : connectivityText}</div>
            {mediaFailed && call.direction === 'outgoing' && (
              <button
                type="button"
                onClick={handleRetryIce}
                className="min-h-[36px] px-3.5 rounded-xl bg-white/15 hover:bg-white/25 text-xs font-semibold inline-flex items-center gap-1.5"
              >
                <RefreshCw className="w-3.5 h-3.5" />
                <span>{lang === 'ar' ? 'إعادة محاولة الاتصال' : 'Retry connection'}</span>
              </button>
            )}
          </div>
        )}
      </div>

      {/* Video / Avatar Stage */}
      <div className="relative w-full max-w-2xl flex-1 my-6 rounded-3xl overflow-hidden bg-[#0B1114] border border-white/10 flex items-center justify-center">
        {endedFlash && (
          <div className="absolute inset-0 z-10 flex flex-col items-center justify-center gap-2 bg-[#0B1114]/85">
            <PhoneOff className="w-10 h-10 text-slate-300" />
            <span className="text-sm text-slate-200">{lang === 'ar' ? 'انتهت المكالمة' : 'Call ended'}</span>
          </div>
        )}
        {call.callType === 'video' ? (
          <>
            <video ref={remoteVideoRef} autoPlay playsInline className="w-full h-full object-cover" />
            <video
              ref={localVideoRef}
              autoPlay
              muted
              playsInline
              className="w-32 sm:w-40 aspect-[3/4] rounded-2xl object-cover border border-white/20 absolute bottom-4 end-4 bg-black"
            />
          </>
        ) : (
          <div className="flex flex-col items-center gap-4">
            <audio ref={remoteAudioRef} autoPlay playsInline className="hidden" />
            <BrandAvatar src={call.peerAvatar} name={call.peerName} size="xl" />
          </div>
        )}
      </div>

      {/* Call Controls */}
      <div className="flex items-center gap-4 mb-4">
        {call.direction === 'incoming' && call.status === 'ringing' ? (
          <>
            <button
              type="button"
              onClick={handleDecline}
              className="w-16 h-16 rounded-full bg-red-600 hover:bg-red-700 flex items-center justify-center"
              aria-label="Decline"
            >
              <PhoneOff className="w-6 h-6" />
            </button>
            <button
              type="button"
              onClick={() => void handleAccept()}
              className="w-16 h-16 rounded-full bg-emerald-600 hover:bg-emerald-700 flex items-center justify-center"
              aria-label="Accept"
            >
              <Phone className="w-6 h-6" />
            </button>
          </>
        ) : (
          <>
            <button
              type="button"
              onClick={cycleAudioRoute}
              className={`w-14 h-14 rounded-full flex items-center justify-center ${
                audioRoute !== 'earpiece' ? 'bg-white text-slate-900' : 'bg-white/15 hover:bg-white/25'
              }`}
              aria-label="Audio route"
            >
              {audioRoute === 'speaker' ? (
                <Volume2 className="w-6 h-6" />
              ) : audioRoute === 'bluetooth' ? (
                <Bluetooth className="w-6 h-6" />
              ) : (
                <Smartphone className="w-6 h-6" />
              )}
            </button>
            <button
              type="button"
              onClick={toggleMic}
              className={`w-14 h-14 rounded-full flex items-center justify-center ${
                micMuted ? 'bg-white text-slate-900' : 'bg-white/15 hover:bg-white/25'
              }`}
              aria-label="Toggle microphone"
            >
              {micMuted ? <MicOff className="w-5 h-5" /> : <Mic className="w-5 h-5" />}
            </button>
            {call.callType === 'video' && (
              <button
                type="button"
                onClick={toggleCam}
                className={`w-14 h-14 rounded-full flex items-center justify-center ${
                  camOff ? 'bg-white text-slate-900' : 'bg-white/15 hover:bg-white/25'
                }`}
                aria-label="Toggle camera"
              >
                {camOff ? <VideoOff className="w-5 h-5" /> : <Video className="w-5 h-5" />}
              </button>
            )}
            {call.callType === 'video' && (
              <button
                type="button"
                onClick={() => void flipCamera()}
                className="w-14 h-14 rounded-full flex items-center justify-center bg-white/15 hover:bg-white/25"
                aria-label="Switch camera"
              >
                <RefreshCw className="w-6 h-6" />
              </button>
            )}
            <button
              type="button"
              onClick={handleEnd}
              className="w-16 h-16 rounded-full bg-red-600 hover:bg-red-700 flex items-center justify-center"
              aria-label="End call"
            >
              <PhoneOff className="w-6 h-6" />
            </button>
          </>
        )}
      </div>
    </div>
  );
};
