import React, { useEffect, useRef, useState } from 'react';
import { Download, FileText, HardDriveDownload } from 'lucide-react';
import type { ChatMessage } from '../types';
import { resolveApiUrl } from '../utils/api';
import { getCachedMediaBlob } from '../lib/localdb';
import { downloadAndCacheMedia } from '../lib/sync';

/**
 * Renders a message attachment from the LOCAL cache when available.
 * Flow: cache hit -> display offline-capable copy.
 *       cache miss -> download fully, save locally, THEN ack to server
 *       (server may then delete its temporary copy).
 * If the server copy already expired and there is no local copy, shows an
 * honest "retention expired" placeholder instead of a broken player.
 */
export function LocalMedia({
  msg,
  currentUserId,
  lang,
  isMine,
}: {
  msg: ChatMessage;
  currentUserId: string;
  lang: string;
  isMine: boolean;
}) {
  const [url, setUrl] = useState<string>('');
  const [state, setState] = useState<'loading' | 'ready' | 'expired'>('loading');
  const startedRef = useRef(false);

  useEffect(() => {
    if (startedRef.current) return;
    startedRef.current = true;
    let cancelled = false;
    (async () => {
      // Sender's own optimistic upload still lives under its clientId key.
      const keys = [msg.id, msg.clientId].filter(Boolean) as string[];
      for (const key of keys) {
        const blob = await getCachedMediaBlob(key);
        if (blob && !cancelled) {
          setUrl(URL.createObjectURL(blob));
          setState('ready');
          return;
        }
      }
      if (msg.mediaDeleted || !msg.mediaUrl) {
        if (!cancelled) setState('expired');
        return;
      }
      const objectUrl = await downloadAndCacheMedia(msg, currentUserId).catch(() => null);
      if (cancelled) {
        if (objectUrl) URL.revokeObjectURL(objectUrl);
        return;
      }
      if (objectUrl) {
        setUrl(objectUrl);
        setState('ready');
      } else {
        setState('expired');
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [msg.id, msg.mediaUrl, msg.mediaDeleted, msg.clientId, currentUserId]);

  useEffect(() => () => {
    if (url.startsWith('blob:')) URL.revokeObjectURL(url);
  }, [url]);

  const expiredBox = (
    <div
      className={`flex items-center gap-2.5 p-2.5 rounded-xl mb-1.5 text-xs ${
        isMine ? 'bg-black/15 text-white/85' : 'bg-slate-100 dark:bg-[#121B20] text-slate-500'
      }`}
    >
      <HardDriveDownload className="w-5 h-5 shrink-0" />
      <span>
        {lang === 'ar'
          ? msg.mediaDeleted
            ? 'انتهت النسخة المؤقتة على الخادم ولم تُحفظ على هذا الجهاز'
            : 'تعذّر تنزيل الوسائط الآن — أعد فتح المحادثة عند عودة الاتصال'
          : msg.mediaDeleted
            ? 'Server temporary copy expired and it was not saved on this device'
            : 'Media could not be downloaded now — reopen the chat when back online'}
      </span>
    </div>
  );

  if (state === 'loading') {
    return (
      <div className={`flex items-center gap-2 p-2.5 rounded-xl mb-1.5 text-xs ${isMine ? 'text-white/80' : 'text-slate-500'}`}>
        <Download className="w-4 h-4 animate-pulse" />
        <span>{lang === 'ar' ? 'جارٍ تنزيل الوسائط وحفظها على الجهاز…' : 'Downloading media to this device…'}</span>
      </div>
    );
  }
  if (state === 'expired' || (!url && msg.mediaDeleted)) return expiredBox;

  if (msg.type === 'image') {
    return <img src={url} alt={msg.mediaName} className="rounded-xl max-h-72 object-cover mb-1.5" />;
  }
  if (msg.type === 'video') {
    return <video src={url} controls className="rounded-xl max-h-72 mb-1.5 w-full" />;
  }
  if (msg.type === 'audio') {
    return <audio src={url} controls className="max-w-full my-1" />;
  }
  if (msg.type === 'file') {
    return (
      <a
        href={url || resolveApiUrl(msg.mediaUrl)}
        download={msg.mediaName}
        className={`flex items-center gap-2.5 p-2.5 rounded-xl mb-1 ${
          isMine ? 'bg-black/15 text-white' : 'bg-slate-100 dark:bg-[#121B20]'
        }`}
      >
        <FileText className="w-5 h-5 shrink-0" />
        <div className="min-w-0">
          <div className="text-xs font-medium truncate">{msg.mediaName}</div>
          <div className="text-[11px] opacity-75 font-mono-tabular">{(msg.mediaSize / 1024).toFixed(1)} KB</div>
        </div>
      </a>
    );
  }
  return null;
}
