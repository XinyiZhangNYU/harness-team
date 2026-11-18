/** Reads QR codes from the camera: the browser's own detector where there is one, else jsQR (loaded on first use). */

type Detect = (frame: HTMLVideoElement) => Promise<string | null>;

interface BarcodeDetectorLike {
  detect(source: CanvasImageSource): Promise<{ rawValue: string }[]>;
}

async function detector(): Promise<Detect> {
  const BD = (globalThis as { BarcodeDetector?: { new (o: { formats: string[] }): BarcodeDetectorLike; getSupportedFormats?: () => Promise<string[]> } }).BarcodeDetector;
  const formats: string[] = (await BD?.getSupportedFormats?.().catch(() => [])) ?? [];
  if (BD && formats.includes('qr_code')) {
    const d = new BD({ formats: ['qr_code'] });
    return async (v) => (await d.detect(v).catch(() => []))[0]?.rawValue ?? null;
  }
  const { default: jsQR } = await import('jsqr');
  const canvas = document.createElement('canvas');
  const ctx = canvas.getContext('2d', { willReadFrequently: true })!;
  return async (v) => {
    // Scaled down: a pairing code fills much of the frame, and small frames decode fast.
    const scale = Math.min(1, 720 / Math.max(v.videoWidth, v.videoHeight));
    canvas.width = Math.round(v.videoWidth * scale);
    canvas.height = Math.round(v.videoHeight * scale);
    ctx.drawImage(v, 0, 0, canvas.width, canvas.height);
    const img = ctx.getImageData(0, 0, canvas.width, canvas.height);
    return jsQR(img.data, img.width, img.height, { inversionAttempts: 'dontInvert' })?.data ?? null;
  };
}

export function canScan(): boolean {
  return !!navigator.mediaDevices?.getUserMedia;
}

/**
 * Shows the back camera in `video` and calls `accept` with each code read until it returns true or `signal` aborts.
 * Rejects if the camera cannot be opened.
 */
export async function scan(video: HTMLVideoElement, accept: (text: string) => boolean, signal: AbortSignal): Promise<void> {
  const stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: { ideal: 'environment' } }, audio: false });
  const stop = () => stream.getTracks().forEach((t) => t.stop());
  if (signal.aborted) return stop();
  signal.addEventListener('abort', stop, { once: true });
  try {
    video.srcObject = stream;
    video.setAttribute('playsinline', '');
    video.muted = true;
    await video.play();
    const detect = await detector();
    while (!signal.aborted) {
      if (video.readyState >= 2 && video.videoWidth > 0) {
        const text = await detect(video);
        if (text && accept(text)) break;
      }
      await new Promise((r) => setTimeout(r, 120));
    }
  } finally {
    stop();
    video.srcObject = null;
  }
}
