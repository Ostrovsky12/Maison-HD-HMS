import { useEffect, useRef, useState } from "react";
import { Camera, Keyboard, ScanLine, X } from "lucide-react";

const FORMATS = ["data_matrix", "qr_code", "pdf417", "code_128", "code_39", "ean_13"];

/**
 * One box for excise stamps: a USB/Bluetooth scanner types into it and
 * presses Enter, a phone/tablet can use the camera, and the series/number can
 * be typed by hand.
 */
export function StampScanner({ onScan, busy, placeholder, dark, autoFocus = true }: {
  onScan: (raw: string) => void | Promise<void>;
  busy?: boolean;
  placeholder?: string;
  dark?: boolean;
  autoFocus?: boolean;
}) {
  const [value, setValue] = useState("");
  const [camera, setCamera] = useState(false);
  const [cameraError, setCameraError] = useState("");
  const inputRef = useRef<HTMLInputElement>(null);
  const videoRef = useRef<HTMLVideoElement>(null);
  const lastRef = useRef<{ code: string; at: number }>({ code: "", at: 0 });

  useEffect(() => { if (autoFocus && !busy) inputRef.current?.focus(); }, [autoFocus, busy]);

  const submit = async (raw: string) => {
    const code = raw.trim();
    if (!code || busy) return;
    setValue("");
    await onScan(code);
    inputRef.current?.focus();
  };

  useEffect(() => {
    if (!camera) return;
    const Detector = (window as any).BarcodeDetector;
    if (!Detector) {
      setCameraError("Цей браузер не читає штрих-коди камерою. Скористайтеся сканером або введіть серію та номер марки.");
      return;
    }
    let stopped = false;
    let stream: MediaStream | null = null;
    let raf = 0;
    (async () => {
      try {
        const supported: string[] = (await Detector.getSupportedFormats?.()) || FORMATS;
        const detector = new Detector({ formats: FORMATS.filter(f => supported.includes(f)) });
        stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: "environment" } });
        if (stopped) { stream.getTracks().forEach(t => t.stop()); return; }
        if (videoRef.current) { videoRef.current.srcObject = stream; await videoRef.current.play(); }
        const tick = async () => {
          if (stopped || !videoRef.current) return;
          try {
            const codes = await detector.detect(videoRef.current);
            const code = codes?.[0]?.rawValue;
            const now = Date.now();
            // The same stamp stays in frame: ignore repeats for 2.5 s.
            if (code && (code !== lastRef.current.code || now - lastRef.current.at > 2500)) {
              lastRef.current = { code, at: now };
              navigator.vibrate?.(60);
              await submit(code);
            }
          } catch { /* frame not ready */ }
          raf = requestAnimationFrame(tick);
        };
        raf = requestAnimationFrame(tick);
      } catch {
        setCameraError("Немає доступу до камери. Дозвольте камеру в браузері або скористайтеся сканером.");
      }
    })();
    return () => { stopped = true; cancelAnimationFrame(raf); stream?.getTracks().forEach(t => t.stop()); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [camera]);

  const box = dark
    ? "bg-white/5 border-white/15 text-white placeholder:text-white/30"
    : "bg-white border-gray-300 text-gray-900 placeholder:text-gray-400";

  return (
    <div className="space-y-2">
      <div className="flex gap-2">
        <div className="relative flex-1">
          <ScanLine className={`absolute left-2.5 top-2.5 w-4 h-4 ${dark ? "text-amber-300" : "text-amber-600"}`} />
          <input
            ref={inputRef}
            value={value}
            disabled={busy}
            onChange={e => setValue(e.target.value)}
            onKeyDown={e => { if (e.key === "Enter") { e.preventDefault(); submit(value); } }}
            placeholder={placeholder || "Відскануйте марку або введіть серію й номер"}
            className={`w-full h-9 rounded-lg border pl-8 pr-3 text-sm font-mono outline-none focus:ring-2 focus:ring-amber-400 ${box}`}
            autoComplete="off"
          />
        </div>
        <button
          type="button"
          onClick={() => { setCameraError(""); setCamera(c => !c); }}
          className={`h-9 px-3 rounded-lg border text-xs font-medium inline-flex items-center gap-1.5 ${camera
            ? "bg-amber-500 border-amber-500 text-white"
            : dark ? "border-white/15 text-white/70 hover:bg-white/10" : "border-gray-300 text-gray-700 hover:bg-gray-50"}`}
        >
          {camera ? <X className="w-4 h-4" /> : <Camera className="w-4 h-4" />} {camera ? "Закрити" : "Камера"}
        </button>
        <button
          type="button"
          onClick={() => submit(value)}
          disabled={!value.trim() || busy}
          className={`h-9 px-3 rounded-lg text-xs font-medium inline-flex items-center gap-1 disabled:opacity-40 ${dark ? "bg-indigo-600 text-white" : "bg-violet-600 text-white"}`}
          title="Додати введений код"
        >
          <Keyboard className="w-4 h-4" />
        </button>
      </div>
      {camera && !cameraError && (
        <div className="relative rounded-xl overflow-hidden bg-black aspect-video">
          <video ref={videoRef} className="w-full h-full object-cover" playsInline muted />
          <div className="absolute inset-0 flex items-center justify-center pointer-events-none">
            <div className="w-40 h-40 border-2 border-amber-400/80 rounded-lg" />
          </div>
          <p className="absolute bottom-1 inset-x-0 text-center text-[11px] text-white/80">Наведіть камеру на штрих-код акцизної марки</p>
        </div>
      )}
      {cameraError && <p className={`text-xs ${dark ? "text-amber-200" : "text-amber-700"}`}>{cameraError}</p>}
    </div>
  );
}
