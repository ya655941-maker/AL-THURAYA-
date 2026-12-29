/**
 * Reduce media size before upload to make sharing more reliable on slow networks.
 * If the browser cannot safely transcode a format, keep the original file.
 */
const IMAGE_MAX_EDGE = 1920;
const IMAGE_QUALITY = 0.78;
const VIDEO_TARGET_BITRATE = 1_200_000;

async function compressImage(file: File): Promise<File> {
  if (!file.type.startsWith('image/') || file.type === 'image/gif' || file.size < 350 * 1024) return file;
  if (typeof createImageBitmap !== 'function') return file;

  try {
    const bitmap = await createImageBitmap(file);
    const scale = Math.min(1, IMAGE_MAX_EDGE / Math.max(bitmap.width, bitmap.height));
    const width = Math.max(1, Math.round(bitmap.width * scale));
    const height = Math.max(1, Math.round(bitmap.height * scale));
    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    const context = canvas.getContext('2d', { alpha: false });
    if (!context) {
      bitmap.close();
      return file;
    }
    context.drawImage(bitmap, 0, 0, width, height);
    bitmap.close();

    const blob = await new Promise<Blob | null>((resolve) =>
      canvas.toBlob(resolve, 'image/jpeg', IMAGE_QUALITY)
    );
    if (!blob || blob.size >= file.size) return file;
    const baseName = file.name.replace(/\.[^.]+$/, '') || 'image';
    return new File([blob], `${baseName}.jpg`, { type: 'image/jpeg', lastModified: Date.now() });
  } catch {
    return file;
  }
}

async function compressVideo(file: File): Promise<File> {
  if (!file.type.startsWith('video/') || file.size < 4 * 1024 * 1024) return file;
  if (typeof MediaRecorder === 'undefined') return file;

  const video = document.createElement('video') as HTMLVideoElement & { captureStream?: () => MediaStream; mozCaptureStream?: () => MediaStream };
  const capture = video.captureStream || video.mozCaptureStream;
  if (!capture) return file;

  const objectUrl = URL.createObjectURL(file);
  let activeStream: MediaStream | null = null;
  let activeRecorder: MediaRecorder | null = null;
  let stopTimer: number | null = null;
  try {
    video.preload = 'auto';
    video.playsInline = true;
    video.src = objectUrl;
    await new Promise<void>((resolve, reject) => {
      video.onloadedmetadata = () => resolve();
      video.onerror = () => reject(new Error('تعذر قراءة الفيديو'));
      video.load();
    });

    const stream = capture.call(video);
    activeStream = stream;
    if (!stream.getVideoTracks().length) return file;
    const supportedType = [
      'video/webm;codecs=vp9,opus',
      'video/webm;codecs=vp8,opus',
      'video/webm',
    ].find((type) => MediaRecorder.isTypeSupported(type));
    if (!supportedType) {
      stream.getTracks().forEach((track) => track.stop());
      return file;
    }

    const recorder = new MediaRecorder(stream, {
      mimeType: supportedType,
      videoBitsPerSecond: VIDEO_TARGET_BITRATE,
      audioBitsPerSecond: 96_000,
    });
    activeRecorder = recorder;
    const chunks: Blob[] = [];
    const result = new Promise<Blob>((resolve, reject) => {
      recorder.ondataavailable = (event) => {
        if (event.data.size > 0) chunks.push(event.data);
      };
      recorder.onerror = () => reject(new Error('فشل ضغط الفيديو'));
      recorder.onstop = () => resolve(new Blob(chunks, { type: supportedType }));
    });

    video.onended = () => {
      if (recorder.state !== 'inactive') recorder.stop();
    };
    recorder.start(1000);
    stopTimer = window.setTimeout(() => {
      if (recorder.state !== 'inactive') recorder.stop();
    }, 180_000);
    await video.play();
    const blob = await result;
    if (!blob.size || blob.size >= file.size) return file;
    const baseName = file.name.replace(/\.[^.]+$/, '') || 'video';
    return new File([blob], `${baseName}.webm`, { type: supportedType, lastModified: Date.now() });
  } catch {
    return file;
  } finally {
    if (stopTimer !== null) window.clearTimeout(stopTimer);
    if (activeRecorder && activeRecorder.state !== 'inactive') activeRecorder.stop();
    activeStream?.getTracks().forEach((track) => track.stop());
    video.pause();
    video.removeAttribute('src');
    video.load();
    URL.revokeObjectURL(objectUrl);
  }
}

export async function compressMediaForUpload(file: File): Promise<File> {
  if (file.type.startsWith('image/')) return compressImage(file);
  if (file.type.startsWith('video/')) return compressVideo(file);
  return file;
}
