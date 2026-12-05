"""onAIr local Faster-Whisper server.

Started and stopped by the onAIr app (lib/whisperService.js); never needs a terminal.
Based on the user's working C:\\Whisper\\server.py: same DLL setup, same model.

- Registers the NVIDIA cuBLAS/cuDNN DLL folders from the venv before importing CTranslate2.
- Loads the model once, then runs real warm-up inferences on the GPU with the VAD
  turned OFF and a non-silent signal, so the decoder actually runs (not skipped).
- Binds 127.0.0.1 only and requires a per-session token.
- Exits by itself when the parent onAIr process dies (no orphan on the GPU).
"""
import argparse
import io
import json
import os
import sys
import threading
import time
import wave
from pathlib import Path

parser = argparse.ArgumentParser()
parser.add_argument("--port", type=int, required=True)
parser.add_argument("--token", required=True)
parser.add_argument("--model", default="turbo")
parser.add_argument("--models-dir", default=r"C:\Whisper\models")
parser.add_argument("--device", default="cuda")
parser.add_argument("--compute-type", default="float16")
parser.add_argument("--parent-pid", type=int, default=0)
parser.add_argument("--warmup-runs", type=int, default=2)
args = parser.parse_args()

# ── CUDA DLLs (same approach as the user's server.py, but relative to this venv) ──
dll_handles = []
nvidia_dirs = [Path(sys.prefix) / "Lib" / "site-packages" / "nvidia"]
for nvidia in nvidia_dirs:
    if nvidia.is_dir():
        for directory in nvidia.rglob("bin"):
            if directory.is_dir():
                os.environ["PATH"] = str(directory) + os.pathsep + os.environ.get("PATH", "")
                if hasattr(os, "add_dll_directory"):
                    dll_handles.append(os.add_dll_directory(str(directory)))

import numpy as np  # noqa: E402
import uvicorn  # noqa: E402
from fastapi import FastAPI, File, Form, Header, HTTPException, Request, UploadFile  # noqa: E402
from fastapi.responses import JSONResponse  # noqa: E402

STATE = {
    "status": "loading",  # loading | warming | ready | error
    "model": args.model,
    "device": args.device,
    "compute_type": args.compute_type,
    "load_ms": None,
    "warmup_ms": [],
    "error": None,
    "versions": {},
    "pid": os.getpid(),
}
model = None
gpu_lock = threading.Lock()
SAMPLE_RATE = 16000


def log(msg):
    try:
        print(f"[onair-whisper] {msg}", flush=True)
    except (OSError, ValueError):
        pass  # stdout pipe closed (parent gone): never let logging block shutdown


def warmup_signal(seconds=2.0):
    """A voiced-like signal (harmonics + light noise). Not silence, so nothing skips it."""
    t = np.arange(int(SAMPLE_RATE * seconds), dtype=np.float32) / SAMPLE_RATE
    f0 = 140 + 30 * np.sin(2 * np.pi * 3 * t)
    phase = 2 * np.pi * np.cumsum(f0) / SAMPLE_RATE
    sig = sum(np.sin(k * phase) / k for k in range(1, 6))
    sig = 0.25 * sig * (0.6 + 0.4 * np.sin(2 * np.pi * 4 * t) ** 2)
    sig += 0.01 * np.random.default_rng(0).standard_normal(sig.shape)
    return sig.astype(np.float32)


def load_model():
    global model
    try:
        import ctranslate2
        import faster_whisper
        from faster_whisper import WhisperModel

        STATE["versions"] = {
            "python": sys.version.split()[0],
            "faster_whisper": faster_whisper.__version__,
            "ctranslate2": ctranslate2.__version__,
            "cuda_devices": ctranslate2.get_cuda_device_count(),
        }
        t0 = time.perf_counter()
        if os.environ.get("ONAIR_WHISPER_FAKE"):
            model = FakeModel()  # protocol tests without a GPU or model download
        else:
            try:
                # Offline first: the model is already in models_dir; no network needed at the defense
                model = WhisperModel(args.model, device=args.device, compute_type=args.compute_type,
                                     download_root=args.models_dir, local_files_only=True)
            except Exception as e:  # noqa: BLE001
                log(f"model not in local cache ({type(e).__name__}); downloading once")
                model = WhisperModel(args.model, device=args.device, compute_type=args.compute_type,
                                     download_root=args.models_dir)
        STATE["load_ms"] = round((time.perf_counter() - t0) * 1000)
        log(f"model loaded in {STATE['load_ms']} ms ({args.device}, {args.compute_type})")

        STATE["status"] = "warming"
        audio = warmup_signal()
        for i in range(max(1, args.warmup_runs)):
            t0 = time.perf_counter()
            with gpu_lock:
                # vad_filter=False on purpose: the warm-up must reach the encoder AND decoder.
                segments, info = model.transcribe(audio, language="pt", beam_size=1, temperature=0,
                                                  vad_filter=False, condition_on_previous_text=False,
                                                  without_timestamps=True)
                list(segments)  # transcribe() is lazy: consuming the generator runs the decoder
            ms = round((time.perf_counter() - t0) * 1000)
            STATE["warmup_ms"].append(ms)
            log(f"warm-up {i + 1}: {ms} ms (audio {info.duration:.1f} s)")
        STATE["status"] = "ready"
        log("ready")
    except Exception as e:  # noqa: BLE001
        STATE["status"] = "error"
        STATE["error"] = f"{type(e).__name__}: {e}"
        log(f"ERROR {STATE['error']}")


class FakeModel:
    """Stand-in used only when ONAIR_WHISPER_FAKE=1 (automated tests)."""

    class _Seg:
        def __init__(self, text):
            self.text, self.no_speech_prob, self.avg_logprob, self.compression_ratio = text, 0.01, -0.2, 1.1

    class _Info:
        def __init__(self, duration):
            self.language, self.duration, self.duration_after_vad = "pt", duration, duration

    def transcribe(self, audio, **kw):
        self.last_kwargs = kw
        dur = len(audio) / SAMPLE_RATE
        text = f"[fake] {dur:.1f}s prompt={bool(kw.get('initial_prompt'))} hotwords={bool(kw.get('hotwords'))} vad={kw.get('vad_filter')}"
        return iter([self._Seg(text)]), self._Info(dur)


def watch_parent(pid):
    """Exit when the onAIr process that started us goes away."""
    if not pid:
        return
    if os.name == "nt":
        import ctypes
        SYNCHRONIZE = 0x00100000
        kernel32 = ctypes.windll.kernel32
        h = kernel32.OpenProcess(SYNCHRONIZE, False, pid)
        if not h:
            log("parent already gone; exiting")
            os._exit(0)
        kernel32.WaitForSingleObject(h, 0xFFFFFFFF)
    else:
        while True:
            try:
                os.kill(pid, 0)
            except OSError:
                break
            time.sleep(1)
    try:
        log("parent exited; shutting down")
    finally:
        os._exit(0)


def read_audio(data: bytes):
    """16 kHz mono PCM16 WAV is parsed directly (no FFmpeg); anything else goes through PyAV."""
    if data[:4] == b"RIFF" and data[8:12] == b"WAVE":
        try:
            with wave.open(io.BytesIO(data)) as w:
                if w.getsampwidth() == 2 and w.getnchannels() == 1 and w.getframerate() == SAMPLE_RATE:
                    pcm = np.frombuffer(w.readframes(w.getnframes()), dtype=np.int16)
                    return pcm.astype(np.float32) / 32768.0
        except wave.Error:
            pass
    return decode_with_pyav(data)


def decode_with_pyav(data: bytes):
    """Decode WebM/Opus (MediaRecorder) or any container to 16 kHz mono float32.
    Not faster_whisper.audio.decode_audio: in faster-whisper 1.2.1 it passes
    metadata_errors= to av.open(), which PyAV 19 rejects (HTTP 500 on WebM)."""
    import av
    chunks = []
    resampler = av.AudioResampler(format="s16", layout="mono", rate=SAMPLE_RATE)
    with av.open(io.BytesIO(data), mode="r") as container:
        stream = next((s for s in container.streams if s.type == "audio"), None)
        if stream is None:
            raise ValueError("no audio stream")
        for frame in container.decode(stream):
            frame.pts = None
            for out in resampler.resample(frame):
                chunks.append(out.to_ndarray().reshape(-1))
        for out in resampler.resample(None):
            chunks.append(out.to_ndarray().reshape(-1))
    if not chunks:
        return np.zeros(0, dtype=np.float32)
    return np.concatenate(chunks).astype(np.float32) / 32768.0


app = FastAPI()


def check_token(token):
    if token != args.token:
        raise HTTPException(status_code=401, detail="invalid token")


KEEPALIVE_AUDIO = None


@app.post("/v1/keepalive")
def keepalive(x_onair_token: str = Header(default="")):
    """Tiny inference while the user is speaking, so the GPU is at full clock when the
    question ends (an idle RTX drops to P3/P5 within seconds: +200-250 ms on the first request).
    Never queues behind a real transcription: skipped if the GPU is busy."""
    global KEEPALIVE_AUDIO
    check_token(x_onair_token)
    if STATE.get("status") != "ready" or model is None:
        return {"ran": False, "reason": "not ready"}
    if not gpu_lock.acquire(blocking=False):
        return {"ran": False, "reason": "busy"}
    try:
        if KEEPALIVE_AUDIO is None:
            KEEPALIVE_AUDIO = warmup_signal(1.0)
        t0 = time.perf_counter()
        segments, _ = model.transcribe(KEEPALIVE_AUDIO, language="pt", beam_size=1, temperature=0,
                                       vad_filter=False, condition_on_previous_text=False,
                                       without_timestamps=True, max_new_tokens=4)
        list(segments)
        return {"ran": True, "ms": round((time.perf_counter() - t0) * 1000)}
    finally:
        gpu_lock.release()


@app.get("/health")
def health(x_onair_token: str = Header(default="")):
    check_token(x_onair_token)
    return STATE


@app.post("/shutdown")
def shutdown(x_onair_token: str = Header(default="")):
    check_token(x_onair_token)
    threading.Timer(0.2, lambda: os._exit(0)).start()
    return {"ok": True}


@app.post("/v1/audio/transcriptions")
def transcribe(
    file: UploadFile = File(...),
    model_name: str = Form("whisper-1", alias="model"),
    language: str = Form("pt"),
    prompt: str = Form(""),
    hotwords: str = Form(""),
    vad_filter: str = Form("true"),
    beam_size: int = Form(1),
    x_onair_token: str = Header(default=""),
):
    check_token(x_onair_token)
    if STATE["status"] != "ready":
        return JSONResponse(status_code=503, content={"error": {"message": f"Whisper {STATE['status']}"}})
    t0 = time.perf_counter()
    audio = read_audio(file.file.read())
    t_decode = time.perf_counter()
    kwargs = dict(language=language or "pt", beam_size=max(1, min(5, beam_size)), temperature=0,
                  vad_filter=vad_filter.lower() != "false", condition_on_previous_text=False,
                  without_timestamps=True)
    if prompt.strip():
        kwargs["initial_prompt"] = prompt.strip()
    if hotwords.strip():
        kwargs["hotwords"] = hotwords.strip()
    with gpu_lock:
        segments, info = model.transcribe(audio, **kwargs)
        segs = list(segments)
    elapsed = (time.perf_counter() - t0) * 1000
    text = " ".join(s.text.strip() for s in segs).strip()
    result = {
        "text": text,
        "language": info.language,
        "duration": round(float(info.duration), 3),
        "duration_after_vad": round(float(getattr(info, "duration_after_vad", info.duration)), 3),
        "segments": len(segs),
        "no_speech_prob": max((s.no_speech_prob for s in segs), default=None),
        "avg_logprob": min((s.avg_logprob for s in segs), default=None),
        "compression_ratio": max((s.compression_ratio for s in segs), default=None),
        "decode_ms": round((t_decode - t0) * 1000),
        "processing_ms": round(elapsed),
    }
    log(f"{result['processing_ms']} ms · {result['duration']} s audio · {text[:80]!r}")
    return result


if __name__ == "__main__":
    threading.Thread(target=watch_parent, args=(args.parent_pid,), daemon=True).start()
    threading.Thread(target=load_model, daemon=True).start()
    log(f"listening on 127.0.0.1:{args.port} (pid {os.getpid()})")
    uvicorn.run(app, host="127.0.0.1", port=args.port, log_level="warning")
