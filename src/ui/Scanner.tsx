import { useEffect, useRef, useState } from 'react';
import jsQR from 'jsqr';
import { ClipboardPaste } from 'lucide-react';

/** Camera scanner with a paste box, because a phone's camera can be blocked or broken. */
export function Scanner({ onCode, pasteLabel }: { onCode: (text: string) => void; pasteLabel: string }) {
  const video = useRef<HTMLVideoElement>(null);
  const latest = useRef(onCode);
  latest.current = onCode;
  const [blocked, setBlocked] = useState(false);
  const [text, setText] = useState('');

  useEffect(() => {
    let stream: MediaStream | undefined;
    let timer: ReturnType<typeof setTimeout>;
    let over = false;
    let last = '';
    const canvas = document.createElement('canvas');
    const g = canvas.getContext('2d', { willReadFrequently: true })!;
    const look = () => {
      const v = video.current;
      if (over || !v) return;
      if (v.videoWidth) {
        const k = Math.min(1, 800 / Math.max(v.videoWidth, v.videoHeight));
        canvas.width = Math.round(v.videoWidth * k);
        canvas.height = Math.round(v.videoHeight * k);
        g.drawImage(v, 0, 0, canvas.width, canvas.height);
        const img = g.getImageData(0, 0, canvas.width, canvas.height);
        const hit = jsQR(img.data, img.width, img.height, { inversionAttempts: 'dontInvert' })?.data;
        if (hit && hit !== last) {
          last = hit;
          latest.current(hit);
        }
      }
      timer = setTimeout(look, 120);
    };
    (async () => {
      try {
        stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: 'environment', width: { ideal: 1280 } } });
        if (over) return stream.getTracks().forEach((t) => t.stop());
        video.current!.srcObject = stream;
        await video.current!.play();
        look();
      } catch {
        if (!over) setBlocked(true);
      }
    })();
    return () => {
      over = true;
      clearTimeout(timer);
      stream?.getTracks().forEach((t) => t.stop());
    };
  }, []);

  return (
    <div className="space-y-3">
      {blocked ? (
        <p className="rounded-2xl bg-sunk p-4 text-center text-muted">The camera isn’t available. Allow it in your browser settings, or paste the code below.</p>
      ) : (
        <video ref={video} muted playsInline aria-label="Camera view" className="mx-auto aspect-square w-full max-w-80 rounded-2xl bg-black object-cover" />
      )}
      <form className="flex gap-2" onSubmit={(e) => {
        e.preventDefault();
        if (text.trim()) latest.current(text.trim());
      }}>
        <input className="field" aria-label={pasteLabel} placeholder={pasteLabel} value={text} onChange={(e) => setText(e.target.value)} autoComplete="off" />
        <button className="btn-soft" aria-label="Use pasted code"><ClipboardPaste size={18} /></button>
      </form>
    </div>
  );
}
