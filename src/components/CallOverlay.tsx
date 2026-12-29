import React, { useEffect, useRef, useState } from 'react';
import { Mic, MicOff, Phone, PhoneOff, Video, VideoOff, Volume2, VolumeX } from 'lucide-react';
import type { Language } from '../types';
import { BrandAvatar } from './BrandMark';
import { apiRequest } from '../utils/api';

declare global {
  interface Window {
    ThurayaAudioRoute?: {
      isAvailable: () => boolean;
      setSpeakerphone: (enabled: boolean) => boolean;
      resetAudioRoute: () => void;
    };
  }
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
  const [speakerOn, setSpeakerOn] = useState(false);
  const remoteAudioRef = useRef<HTMLAudioElement | null>(null);

  const pcRef = useRef<RTCPeerConnection | null>(null);
  const localStreamRef = useRef<MediaStream | null>(null);
  const localVideoRef = useRef<HTMLVideoElement | null>(null);
  const remoteVideoRef = useRef<HTMLVideoElement | null>(null);
  const processedIdxRef = useRef(0);
  const pendingIceRef = useRef<RTCIceCandidateInit[]>([]);
  const acceptedRef = useRef(call.status === 'active');
  const answeredRef = useRef(false);

  // Keep acceptedRef synced with status
  useEffect(() => {
    if (call.status === 'active') acceptedRef.current = true;
  }, [call.status]);

  // Subtle Web Audio ringtone when ringing
  useEffect(() => {
    if (call.status !== 'ringing') return;
    let ctx: AudioContext | null = null;
    let timer: number | null = null;
    try {
      ctx = new AudioContext();
      const beep = () => {
        if (!ctx) return;
        const osc = ctx.createOscillator();
        const gain = ctx.createGain();
        osc.frequency.value = call.direction === 'incoming' ? 520 : 440;
        gain.gain.value = 0.04;
        osc.connect(gain);
        gain.connect(ctx.destination);
        osc.start();
        setTimeout(() => {
          try {
            osc.stop();
          } catch {}
        }, 350);
      };
      beep();
      timer = window.setInterval(beep, 2200);
    } catch {
      // AudioContext blocked before gesture
    }
    return () => {
      if (timer) clearInterval(timer);
      ctx?.close().catch(() => {});
    };
  }, [call.status, call.direction]);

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
  }, [call.direction, call.status, call.callId, call.peerId]);

  // Timer when active
  useEffect(() => {
    if (call.status !== 'active') return;
    const id = window.setInterval(() => setElapsed((s) => s + 1), 1000);
    return () => clearInterval(id);
  }, [call.status]);

  const cleanupMedia = () => {
    pendingIceRef.current = [];
    localStreamRef.current?.getTracks().forEach((tr) => tr.stop());
    localStreamRef.current = null;
    pcRef.current?.close();
    pcRef.current = null;
  };

  const flushPendingIce = async (pc: RTCPeerConnection) => {
    if (!pc.remoteDescription) return;
    const queued = pendingIceRef.current.splice(0, pendingIceRef.current.length);
    for (const candidate of queued) {
      await pc.addIceCandidate(new RTCIceCandidate(candidate)).catch(() => {});
    }
  };

  const sendAnswerIfReady = async (pc: RTCPeerConnection) => {
    if (answeredRef.current || !acceptedRef.current || !pc.remoteDescription || call.direction !== 'incoming') return;
    answeredRef.current = true;
    const answer = await pc.createAnswer();
    await pc.setLocalDescription(answer);
    onSendWs('call:accept', { callId: call.callId, targetUserId: call.peerId });
    onSendWs('call:answer', { callId: call.callId, targetUserId: call.peerId, answer });
  };

  const initPeerConnection = async () => {
    if (pcRef.current) return pcRef.current;
    // TURN relay credentials come from the server so calls also connect on
    // mobile networks that block direct peer-to-peer traffic.
    let iceServers: RTCIceServer[] = [
      { urls: 'stun:stun.l.google.com:19302' },
      { urls: 'stun:stun1.l.google.com:19302' },
    ];
    try {
      const res = await apiRequest<{ iceServers: RTCIceServer[] }>('/api/rtc/ice-servers');
      if (Array.isArray(res.iceServers) && res.iceServers.length > 0) iceServers = res.iceServers;
    } catch {
      // fall back to public STUN
    }
    if (pcRef.current) return pcRef.current;
    const pc = new RTCPeerConnection({ iceServers });
    pcRef.current = pc;

    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: true,
        video: call.callType === 'video',
      });
      localStreamRef.current = stream;
      if (localVideoRef.current) {
        localVideoRef.current.srcObject = stream;
      }
      stream.getTracks().forEach((track) => pc.addTrack(track, stream));
    } catch {
      setMediaError(lang === 'ar' ? 'تعذر الوصول للميكروفون أو الكاميرا' : 'Cannot access mic/camera');
    }

    pc.ontrack = (ev) => {
      if (ev.streams[0]) {
        if (remoteVideoRef.current) remoteVideoRef.current.srcObject = ev.streams[0];
        if (remoteAudioRef.current) {
          remoteAudioRef.current.srcObject = ev.streams[0];
          void remoteAudioRef.current.play().catch(() => {
            setMediaError(lang === 'ar' ? 'اضغط زر مكبر الصوت لتشغيل صوت الطرف الآخر' : 'Tap speaker to enable remote audio');
          });
        }
      }
    };

    pc.onicecandidate = (ev) => {
      if (ev.candidate && call.callId) {
        onSendWs('call:ice', {
          callId: call.callId,
          targetUserId: call.peerId,
          candidate: ev.candidate,
        });
      }
    };

    return pc;
  };

  // Start outgoing offer once callId exists
  useEffect(() => {
    if (call.direction === 'outgoing' && call.callId) {
      (async () => {
        try {
          const pc = await initPeerConnection();
          const offer = await pc.createOffer();
          await pc.setLocalDescription(offer);
          onSendWs('call:offer', {
            callId: call.callId,
            targetUserId: call.peerId,
            offer,
          });
        } catch {
          setMediaError(lang === 'ar' ? 'تعذر بدء اتصال المكالمة' : 'Failed to start call connection');
        }
      })();
    }
  }, [call.callId]);

  useEffect(() => {
    return () => {
      window.ThurayaAudioRoute?.resetAudioRoute();
      cleanupMedia();
    };
  }, []);

  // Process incoming WebRTC signaling events with ICE queuing and answer handshaking
  useEffect(() => {
    while (processedIdxRef.current < wsSignalQueue.length) {
      const item = wsSignalQueue[processedIdxRef.current++];
      if (String(item.payload.callId || '') !== call.callId) continue;

      if (item.event === 'call:offer' && item.payload.offer) {
        (async () => {
          const pc = await initPeerConnection();
          if (pc.signalingState === 'stable') {
            await pc.setRemoteDescription(new RTCSessionDescription(item.payload.offer as RTCSessionDescriptionInit));
            await flushPendingIce(pc);
            await sendAnswerIfReady(pc);
          }
        })().catch(() => {});
      } else if (item.event === 'call:answer' && item.payload.answer) {
        const pc = pcRef.current;
        if (pc && pc.signalingState !== 'stable') {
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
        onCloseCall();
      }
    }
  }, [wsSignalQueue.length]);

  const handleAccept = async () => {
    acceptedRef.current = true;
    onAcceptIncoming();
    const pc = await initPeerConnection();
    if (call.incomingOffer && !pc.remoteDescription && pc.signalingState === 'stable') {
      await pc.setRemoteDescription(new RTCSessionDescription(call.incomingOffer));
      await flushPendingIce(pc);
    }
    if (pc.remoteDescription) {
      await sendAnswerIfReady(pc);
    } else {
      onSendWs('call:accept', { callId: call.callId, targetUserId: call.peerId });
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

  const toggleMic = () => {
    const tracks = localStreamRef.current?.getAudioTracks() || [];
    tracks.forEach((tr) => (tr.enabled = micMuted));
    setMicMuted(!micMuted);
  };

  const toggleSpeaker = () => {
    const next = !speakerOn;
    const audioRoute = window.ThurayaAudioRoute;
    if (audioRoute?.isAvailable()) {
      const applied = audioRoute.setSpeakerphone(next);
      if (!applied) {
        setMediaError(lang === 'ar' ? 'تعذر تغيير مخرج الصوت' : 'Could not change audio output');
        return;
      }
      setSpeakerOn(next);
      setMediaError(null);
      return;
    }

    const audioElement = remoteAudioRef.current;
    const mediaWithSink = audioElement as (HTMLAudioElement & { setSinkId?: (sinkId: string) => Promise<void> }) | null;
    if (mediaWithSink?.setSinkId) {
      void mediaWithSink.setSinkId('default').then(() => {
        setSpeakerOn(next);
        setMediaError(null);
      }).catch(() => {
        setMediaError(lang === 'ar' ? 'مكبر الصوت غير مدعوم على هذا الجهاز' : 'Speaker routing is not supported on this device');
      });
      return;
    }
    setMediaError(lang === 'ar' ? 'مكبر الصوت يحتاج نسخة أندرويد المحدّثة من التطبيق' : 'Speakerphone requires the updated Android app');
  };

  const toggleCam = () => {
    const tracks = localStreamRef.current?.getVideoTracks() || [];
    tracks.forEach((tr) => (tr.enabled = camOff));
    setCamOff(!camOff);
  };

  const mm = String(Math.floor(elapsed / 60)).padStart(2, '0');
  const ss = String(elapsed % 60).padStart(2, '0');

  return (
    <div className="fixed inset-0 z-50 bg-[#061619]/95 text-white flex flex-col items-center justify-between p-6">
      <div className="text-center space-y-2 mt-4">
        <div className="text-xs text-[#F3D999] font-medium">
          {call.callType === 'video'
            ? lang === 'ar'
              ? 'مكالمة فيديو مشفرة (WebRTC DTLS-SRTP)'
              : 'Encrypted Video Call (WebRTC DTLS-SRTP)'
            : lang === 'ar'
              ? 'مكالمة صوتية مشفرة (WebRTC DTLS-SRTP)'
              : 'Encrypted Audio Call (WebRTC DTLS-SRTP)'}
        </div>
        <h2 className="text-2xl font-bold">{call.peerName}</h2>
        <div className="text-sm text-slate-300 font-mono-tabular">
          {call.status === 'ringing'
            ? call.direction === 'incoming'
              ? lang === 'ar'
                ? 'مكالمة واردة...'
                : 'Incoming call...'
              : lang === 'ar'
                ? 'جارٍ الرنين...'
                : 'Ringing...'
            : `${mm}:${ss}`}
        </div>
        {mediaError && <div className="text-xs text-amber-300">{mediaError}</div>}
      </div>

      {/* Video / Avatar Stage */}
      <div className="relative w-full max-w-2xl flex-1 my-6 rounded-3xl overflow-hidden bg-[#0B1114] border border-white/10 flex items-center justify-center">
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
            <audio ref={remoteAudioRef} autoPlay playsInline />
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
              onClick={handleAccept}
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
              onClick={toggleSpeaker}
              className={`w-14 h-14 rounded-full flex items-center justify-center ${
                speakerOn ? 'bg-white text-slate-900' : 'bg-white/15 hover:bg-white/25'
              }`}
              aria-label={lang === 'ar' ? (speakerOn ? 'إيقاف مكبر الصوت' : 'تشغيل مكبر الصوت') : (speakerOn ? 'Turn speaker off' : 'Turn speaker on')}
              title={lang === 'ar' ? 'مكبر الصوت' : 'Speaker'}
            >
              {speakerOn ? <Volume2 className="w-5 h-5" /> : <VolumeX className="w-5 h-5" />}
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
