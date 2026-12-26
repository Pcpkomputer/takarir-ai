#!/usr/bin/env python3
"""
Two-stage Japanese transcription & forced-alignment worker for takarir-ai:
  Stage 1: anime-whisper (HuggingFace transformers pipeline)
  Stage 2: Japanese Wav2Vec2 forced alignment (whisperx)

Usage:
  python whisperx_worker.py download --cache-dir <dir> --asr-repo <repo> --align-repo <repo> --marker <path>
  python whisperx_worker.py transcribe --input <wav> --cache-dir <dir> --asr-repo <repo> --align-repo <repo> --language <lang> --output <json>
"""

import argparse
import json
import os
import sys
import threading
import time
from pathlib import Path


def emit_progress(
    stage: str,
    downloaded_bytes: int,
    total_bytes: int,
    percent: int,
    status: str = "downloading",
    error=None,
    log: str = None,
):
    payload = {
        "type": "progress",
        "status": status,
        "stage": stage,
        "downloadedBytes": int(downloaded_bytes),
        "totalBytes": int(total_bytes),
        "percent": int(max(0, min(100, percent))),
        "log": log,
        "error": error,
    }
    print(json.dumps(payload), flush=True)


def get_dir_size(path: Path) -> int:
    total = 0
    if not path.exists():
        return 0
    for root, _, files in os.walk(path):
        for name in files:
            fp = os.path.join(root, name)
            try:
                if not os.path.islink(fp):
                    total += os.path.getsize(fp)
            except OSError:
                pass
    return total


def format_mb(num_bytes: int) -> str:
    return f"{num_bytes / (1024 * 1024):.1f} MB"


def cmd_download(args):
    # Force standard HTTP streaming so progress updates smoothly KB-by-KB
    # instead of stalling behind hf_xet's 16–64 MB chunk buffer.
    os.environ["HF_HUB_DISABLE_XET"] = "1"
    from huggingface_hub import snapshot_download
    from tqdm.auto import tqdm as BaseTqdm

    cache_dir = Path(args.cache_dir)
    cache_dir.mkdir(parents=True, exist_ok=True)
    marker_path = Path(args.marker)
    marker_path.parent.mkdir(parents=True, exist_ok=True)

    p_min = int(args.percent_min)
    p_max = int(args.percent_max)
    p_span = max(1, p_max - p_min)
    # Split worker's range: Stage 1 (anime-whisper ~3.0GB) gets 70%, Stage 2 (Wav2Vec2 ~1.2GB) gets 30%
    s1_min, s1_max = p_min, p_min + int(p_span * 0.70)
    s2_min, s2_max = s1_max, p_max

    start_ts = time.time()

    def repo_cache_dir(repo_id: str) -> Path:
        return cache_dir / f"models--{repo_id.replace('/', '--')}"

    def make_stage_tracker(stage_label: str, repo_id: str, range_min: int, range_max: int, hint_bytes: int):
        # Shared byte accumulator across concurrent file downloads in this stage
        stage_start = time.time()
        target_dir = repo_cache_dir(repo_id)
        initial_dir_bytes = get_dir_size(target_dir)
        state = {
            "total": 0,
            "done": 0,
            "last_emit": 0.0,
            "bars": {},
            "stage_start": stage_start,
            "stop": threading.Event(),
            "desc": "",
        }
        lock = threading.Lock()
        span = max(1, range_max - range_min)

        def emit_snapshot(done_bytes: int, total_bytes: int, desc: str = ""):
            now = time.time()
            safe_total = max(1, total_bytes if total_bytes > 0 else hint_bytes)
            safe_done = min(safe_total, max(0, done_bytes))
            frac = safe_done / safe_total
            cap = range_max - 1 if range_max == p_max else range_max
            pct = min(cap, max(range_min, int(range_min + frac * span)))
            elapsed_stage = max(0.2, now - state["stage_start"])
            net_bytes = max(0, safe_done - initial_dir_bytes)
            speed_mb_s = (net_bytes / (1024 * 1024)) / elapsed_stage if net_bytes > 0 else (safe_done / (1024 * 1024)) / elapsed_stage
            elapsed_all = int(now - start_ts)
            extra = f" · {desc}" if desc else ""
            log_line = (
                f"{format_mb(safe_done)} / {format_mb(safe_total)}"
                f" · {speed_mb_s:.2f} MB/s · {elapsed_all}s{extra}"
            )
            emit_progress(stage_label, safe_done, safe_total, pct, log=log_line)

        def heartbeat():
            while not state["stop"].is_set():
                time.sleep(1.0)
                if state["stop"].is_set():
                    break
                with lock:
                    now = time.time()
                    if now - state["last_emit"] < 0.95:
                        continue
                    state["last_emit"] = now
                    dir_bytes = get_dir_size(target_dir)
                    done = max(state["done"], dir_bytes)
                    total = state["total"] if state["total"] > 0 else hint_bytes
                    desc = state["desc"]
                emit_snapshot(done, total, desc)

        hb_thread = threading.Thread(target=heartbeat, daemon=True)
        hb_thread.start()

        class SmoothTqdm(BaseTqdm):
            def __init__(self, *t_args, **t_kwargs):
                unit = str(t_kwargs.get("unit") or "").lower()
                total_arg = int(t_kwargs.get("total") or 0)
                self._is_byte_bar = unit.startswith("b") or total_arg > 1000
                super().__init__(*t_args, **t_kwargs)
                if self._is_byte_bar:
                    with lock:
                        bar_id = id(self)
                        state["bars"][bar_id] = {"total": int(self.total or 0), "done": int(self.n or 0)}
                        state["total"] = sum(b["total"] for b in state["bars"].values())
                        state["done"] = sum(b["done"] for b in state["bars"].values())
                        if getattr(self, "desc", None):
                            state["desc"] = str(self.desc)[:28]

            def update(self, n=1):
                res = super().update(n)
                if self._is_byte_bar:
                    snapshot = None
                    with lock:
                        bar_id = id(self)
                        state["bars"][bar_id] = {"total": int(self.total or 0), "done": int(self.n or 0)}
                        state["total"] = sum(b["total"] for b in state["bars"].values())
                        state["done"] = sum(b["done"] for b in state["bars"].values())
                        if getattr(self, "desc", None):
                            state["desc"] = str(self.desc)[:28]
                        now = time.time()
                        if now - state["last_emit"] >= 0.4:
                            state["last_emit"] = now
                            snapshot = (state["done"], state["total"], state["desc"])
                    if snapshot:
                        emit_snapshot(*snapshot)
                return res

            def close(self):
                if self._is_byte_bar:
                    with lock:
                        bar_id = id(self)
                        if bar_id in state["bars"]:
                            final_t = int(self.total or state["bars"][bar_id]["total"])
                            final_n = int(self.n or state["bars"][bar_id]["done"])
                            state["bars"][bar_id] = {"total": max(final_t, final_n), "done": final_n}
                            state["total"] = sum(b["total"] for b in state["bars"].values())
                            state["done"] = sum(b["done"] for b in state["bars"].values())
                return super().close()

        def stop():
            state["stop"].set()
            hb_thread.join(timeout=1.5)

        return SmoothTqdm, stop

    skip_patterns = ["*.h5", "*.ot", "*.msgpack", "tf_model*", "flax_model*", "rust_model*"]

    try:
        asr_hint = 3000 * 1024 * 1024
        align_hint = 1200 * 1024 * 1024

        emit_progress(
            "1/2 anime-whisper",
            get_dir_size(repo_cache_dir(args.asr_repo)),
            asr_hint,
            s1_min,
            log=f"Downloading {args.asr_repo}...",
        )
        print(f"[whisperx] Downloading stage 1: {args.asr_repo} -> {cache_dir}", file=sys.stderr, flush=True)
        s1_tqdm, s1_stop = make_stage_tracker("1/2 anime-whisper", args.asr_repo, s1_min, s1_max, asr_hint)
        try:
            snapshot_download(
                repo_id=args.asr_repo,
                cache_dir=str(cache_dir),
                ignore_patterns=skip_patterns,
                tqdm_class=s1_tqdm,
            )
        finally:
            s1_stop()

        emit_progress(
            "2/2 Wav2Vec2",
            get_dir_size(repo_cache_dir(args.align_repo)),
            align_hint,
            s2_min,
            log=f"Downloading {args.align_repo}...",
        )
        print(f"[whisperx] Downloading stage 2: {args.align_repo} -> {cache_dir}", file=sys.stderr, flush=True)
        s2_tqdm, s2_stop = make_stage_tracker("2/2 Wav2Vec2", args.align_repo, s2_min, s2_max, align_hint)
        try:
            snapshot_download(
                repo_id=args.align_repo,
                cache_dir=str(cache_dir),
                ignore_patterns=skip_patterns,
                tqdm_class=s2_tqdm,
            )
        finally:
            s2_stop()

        final_bytes = get_dir_size(cache_dir)
        marker_data = {
            "asrRepo": args.asr_repo,
            "alignRepo": args.align_repo,
            "cacheDir": str(cache_dir),
            "sizeBytes": final_bytes,
            "installedAt": int(time.time()),
        }
        marker_path.write_text(json.dumps(marker_data, indent=2), encoding="utf-8")

        emit_progress("Done", final_bytes, final_bytes, 100, status="done", log=f"Complete ({format_mb(final_bytes)})")
    except Exception as exc:
        emit_progress("download", 0, 1, 0, status="error", error=str(exc), log=str(exc))
        sys.exit(1)


def pick_devices():
    import torch

    if torch.cuda.is_available():
        return "cuda", torch.float16, "cuda"
    if getattr(torch.backends, "mps", None) and torch.backends.mps.is_available():
        # Use Apple Silicon GPU (MPS) for Stage 1 anime-whisper (~5-10x faster than CPU),
        # and keep Stage 2 Wav2Vec2 alignment on CPU for compatibility.
        return "mps", torch.float16, "cpu"
    return "cpu", torch.float32, "cpu"


def clean_transcript_text(text: str) -> str:
    if not text:
        return ""
    cleaned = text.replace("\ufffd", "").strip()
    return " ".join(cleaned.split())


def segment_audio_vad(
    audio,
    sr: int = 16000,
    frame_ms: int = 20,
    min_speech_s: float = 0.25,
    min_silence_s: float = 0.28,
    pad_s: float = 0.14,
    max_segment_s: float = 12.0,
):
    """
    Lightweight, zero-download adaptive RMS-energy VAD that splits 16 kHz audio
    into short utterance windows suitable for anime-whisper + Wav2Vec2 alignment.
    """
    import numpy as np

    total_samples = len(audio)
    total_s = total_samples / sr
    if total_samples == 0 or total_s < 0.15:
        return []

    frame_len = max(1, int(sr * frame_ms / 1000))
    n_frames = total_samples // frame_len
    if n_frames == 0:
        return [(0.0, round(total_s, 3))]

    trimmed = audio[: n_frames * frame_len].reshape(n_frames, frame_len)
    rms = np.sqrt(np.mean(trimmed * trimmed, axis=1) + 1e-12)

    # Adaptive threshold between noise floor (20th pct) and speech peak (90th pct)
    noise_floor = float(np.percentile(rms, 20))
    speech_level = float(np.percentile(rms, 90))
    if speech_level < 1e-4:
        return []
    threshold = max(0.008, noise_floor + 0.18 * (speech_level - noise_floor))
    threshold = min(threshold, speech_level * 0.65)

    active = rms >= threshold

    # Smooth out tiny gaps (< min_silence_s)
    min_sil_frames = max(1, int(min_silence_s * 1000 / frame_ms))
    raw_spans = []
    in_speech = False
    start_f = 0
    for i, val in enumerate(active):
        if val and not in_speech:
            in_speech = True
            start_f = i
        elif not val and in_speech:
            in_speech = False
            raw_spans.append([start_f, i])
    if in_speech:
        raw_spans.append([start_f, n_frames])

    merged = []
    for sp in raw_spans:
        if merged and (sp[0] - merged[-1][1]) <= min_sil_frames:
            merged[-1][1] = sp[1]
        else:
            merged.append(sp)

    min_speech_frames = max(1, int(min_speech_s * 1000 / frame_ms))
    pad_frames = int(pad_s * 1000 / frame_ms)
    max_frames = max(min_speech_frames, int(max_segment_s * 1000 / frame_ms))

    # Split overly long segments at the quietest energy frame near the end of the window
    final_frames = []
    for s, e in merged:
        if (e - s) < min_speech_frames:
            continue
        cur = s
        while (e - cur) > max_frames:
            search_start = cur + int(max_frames * 0.55)
            search_end = min(e, cur + max_frames)
            if search_end <= search_start:
                cut = cur + max_frames
            else:
                cut = search_start + int(np.argmin(rms[search_start:search_end]))
            final_frames.append((cur, cut))
            cur = cut
        if (e - cur) >= min_speech_frames:
            final_frames.append((cur, e))

    # Apply small padding and prevent overlap with neighboring segments
    spans = []
    for idx, (s, e) in enumerate(final_frames):
        ps = max(0, s - pad_frames)
        pe = min(n_frames, e + pad_frames)
        if idx > 0:
            prev_e = int(round(spans[-1][1] * 1000 / frame_ms))
            if ps < prev_e:
                mid = (ps + prev_e) // 2
                spans[-1] = (spans[-1][0], round(mid * frame_ms / 1000.0, 3))
                ps = mid
        s_sec = round(ps * frame_ms / 1000.0, 3)
        e_sec = round(pe * frame_ms / 1000.0, 3)
        if e_sec > s_sec + 0.1:
            spans.append((s_sec, e_sec))

    # Fallback: if VAD found nothing on a very quiet clip, split into 10s windows
    if not spans:
        step = max_segment_s
        t = 0.0
        while t < total_s - 0.15:
            spans.append((round(t, 3), round(min(total_s, t + step), 3)))
            t += step

    return spans


def run_stage1_transcription(audio, asr_repo: str, cache_dir: str, language: str, device: str, torch_dtype, spans):
    import torch
    from transformers import AutoModelForSpeechSeq2Seq, AutoProcessor

    os.environ["HF_HOME"] = cache_dir
    t0 = time.time()
    print(f"[whisperx] Stage 1: loading {asr_repo} on {device} ({torch_dtype})...", file=sys.stderr, flush=True)

    processor = AutoProcessor.from_pretrained(asr_repo, cache_dir=cache_dir)
    model_kwargs = {"cache_dir": cache_dir}
    try:
        model = AutoModelForSpeechSeq2Seq.from_pretrained(asr_repo, dtype=torch_dtype, **model_kwargs)
    except TypeError:
        model = AutoModelForSpeechSeq2Seq.from_pretrained(asr_repo, torch_dtype=torch_dtype, **model_kwargs)
    model.to(device)
    model.eval()

    lang = (language or "").strip().lower()
    target_lang = "japanese" if lang in ("", "auto", "ja", "japanese") else lang
    forced_decoder_ids = processor.get_decoder_prompt_ids(language=target_lang, task="transcribe")

    sr = 16000
    segments = []
    print(f"[whisperx] Stage 1: transcribing {len(spans)} VAD segments on {device}...", file=sys.stderr, flush=True)
    with torch.no_grad():
        for idx, (start_s, end_s) in enumerate(spans):
            s_idx = max(0, int(start_s * sr))
            e_idx = min(len(audio), int(end_s * sr))
            clip = audio[s_idx:e_idx]
            if len(clip) < int(0.15 * sr):
                continue
            inputs = processor(clip, sampling_rate=sr, return_tensors="pt")
            input_features = inputs.input_features.to(device=device, dtype=torch_dtype)
            generated_ids = model.generate(
                input_features,
                forced_decoder_ids=forced_decoder_ids,
                max_new_tokens=256,
            )
            decoded = processor.batch_decode(generated_ids, skip_special_tokens=True)
            text = clean_transcript_text(decoded[0] if decoded else "")
            if text:
                segments.append({"start": start_s, "end": max(start_s + 0.1, end_s), "text": text})
            if (idx + 1) % 3 == 0 or (idx + 1) == len(spans):
                print(
                    f"[whisperx] Stage 1 progress: {idx + 1}/{len(spans)} ({time.time() - t0:.1f}s)",
                    file=sys.stderr,
                    flush=True,
                )

    # Free MPS memory before Stage 2 runs on CPU
    del model
    if device == "mps" and hasattr(torch.mps, "empty_cache"):
        torch.mps.empty_cache()
    elif device == "cuda":
        torch.cuda.empty_cache()

    print(f"[whisperx] Stage 1 done in {time.time() - t0:.1f}s ({len(segments)} segments)", file=sys.stderr, flush=True)
    return segments, target_lang


def align_segments_per_utterance(raw_segments, audio, align_model, metadata, align_device, whisperx):
    """Align each utterance individually so one noisy/SFX segment never breaks the whole clip."""
    import math

    aligned_out = []
    for seg in raw_segments:
        vad_start = float(seg["start"])
        vad_end = max(vad_start + 0.1, float(seg["end"]))
        text = seg["text"]
        try:
            res = whisperx.align(
                [seg],
                align_model,
                metadata,
                audio,
                align_device,
                return_char_alignments=False,
            )
            segs = res.get("segments") or []
            if segs:
                a_start = segs[0].get("start")
                a_end = segs[0].get("end")
                if (
                    a_start is not None
                    and a_end is not None
                    and math.isfinite(float(a_start))
                    and math.isfinite(float(a_end))
                    and float(a_end) > float(a_start)
                ):
                    clamped_start = max(vad_start - 0.15, float(a_start))
                    clamped_end = min(vad_end + 0.15, float(a_end))
                    if clamped_end > clamped_start + 0.08:
                        aligned_out.append({
                            "start": round(max(0.0, clamped_start), 3),
                            "end": round(clamped_end, 3),
                            "text": text,
                        })
                        continue
        except Exception as seg_err:
            print(f"[whisperx] Align fallback for [{vad_start:.2f}-{vad_end:.2f}]: {seg_err}", file=sys.stderr, flush=True)
        aligned_out.append({
            "start": round(max(0.0, vad_start), 3),
            "end": round(vad_end, 3),
            "text": text,
        })
    return aligned_out


def load_wav_16k_mono(wav_path: str):
    """Load a 16 kHz mono PCM WAV directly via stdlib wave (no ffmpeg PATH dependency)."""
    import wave
    import numpy as np

    with wave.open(wav_path, "rb") as wf:
        n_channels = wf.getnchannels()
        sampwidth = wf.getsampwidth()
        framerate = wf.getframerate()
        n_frames = wf.getnframes()
        raw = wf.readframes(n_frames)

    if sampwidth == 2 and framerate == 16000:
        arr = np.frombuffer(raw, dtype=np.int16).astype(np.float32) / 32768.0
        if n_channels > 1:
            arr = arr.reshape(-1, n_channels).mean(axis=1)
        return arr

    # Fallback if not already 16kHz 16-bit PCM WAV
    import whisperx
    return whisperx.load_audio(wav_path)


def cmd_transcribe(args):
    import torch
    import whisperx

    asr_device, asr_dtype, align_device = pick_devices()
    lang = (args.language or "ja").strip().lower()
    align_lang = "ja" if lang in ("", "auto", "japanese", "ja") else lang

    t_all = time.time()
    audio = load_wav_16k_mono(args.input)
    spans = segment_audio_vad(audio, sr=16000)
    print(f"[whisperx] VAD detected {len(spans)} speech segments", file=sys.stderr, flush=True)

    if not spans:
        out = {"text": "", "segments": [], "model": "anime-whisper-aligned", "engine": "whisperx"}
        Path(args.output).write_text(json.dumps(out, ensure_ascii=False), encoding="utf-8")
        sys.stdout.flush()
        sys.stderr.flush()
        os._exit(0)

    # Stage 1: anime-whisper transcription per VAD segment (auto-fallback to CPU if MPS hits an unsupported op)
    try:
        raw_segments, _ = run_stage1_transcription(
            audio=audio,
            asr_repo=args.asr_repo,
            cache_dir=args.cache_dir,
            language=lang,
            device=asr_device,
            torch_dtype=asr_dtype,
            spans=spans,
        )
    except Exception as stage1_err:
        if asr_device != "cpu":
            print(f"[whisperx] Stage 1 failed on {asr_device}, retrying on CPU: {stage1_err}", file=sys.stderr, flush=True)
            raw_segments, _ = run_stage1_transcription(
                audio=audio,
                asr_repo=args.asr_repo,
                cache_dir=args.cache_dir,
                language=lang,
                device="cpu",
                torch_dtype=torch.float32,
                spans=spans,
            )
        else:
            raise

    if not raw_segments:
        out = {"text": "", "segments": [], "model": "anime-whisper-aligned", "engine": "whisperx"}
        Path(args.output).write_text(json.dumps(out, ensure_ascii=False), encoding="utf-8")
        sys.stdout.flush()
        sys.stderr.flush()
        os._exit(0)

    # Stage 2: Japanese Wav2Vec2 forced alignment per utterance via WhisperX
    try:
        t1 = time.time()
        print(f"[whisperx] Stage 2: aligning {len(raw_segments)} segments with {args.align_repo} on {align_device}...", file=sys.stderr, flush=True)
        align_model, metadata = whisperx.load_align_model(
            language_code=align_lang,
            device=align_device,
            model_name=args.align_repo,
            model_dir=args.cache_dir,
        )
        segments = align_segments_per_utterance(raw_segments, audio, align_model, metadata, align_device, whisperx)
        print(f"[whisperx] Stage 2 done in {time.time() - t1:.1f}s (total {time.time() - t_all:.1f}s)", file=sys.stderr, flush=True)
    except Exception as align_err:
        print(f"Warning: WhisperX alignment failed, using VAD timestamps: {align_err}", file=sys.stderr, flush=True)
        segments = [
            {
                "start": round(max(0.0, float(s["start"])), 3),
                "end": round(max(float(s["start"]) + 0.1, float(s["end"])), 3),
                "text": s["text"],
            }
            for s in raw_segments
            if s.get("text")
        ]

    out = {
        "text": " ".join(s["text"] for s in segments),
        "segments": segments,
        "model": "anime-whisper-aligned",
        "engine": "whisperx",
    }
    Path(args.output).write_text(json.dumps(out, ensure_ascii=False), encoding="utf-8")
    print(f"[whisperx] Wrote {len(segments)} segments to {args.output}, exiting cleanly.", file=sys.stderr, flush=True)
    sys.stdout.flush()
    sys.stderr.flush()
    # Avoid macOS PyTorch MPS / multiprocessing.resource_tracker shutdown deadlock
    os._exit(0)


def main():
    parser = argparse.ArgumentParser()
    sub = parser.add_subparsers(dest="command", required=True)

    p_dl = sub.add_parser("download")
    p_dl.add_argument("--cache-dir", required=True)
    p_dl.add_argument("--asr-repo", required=True)
    p_dl.add_argument("--align-repo", required=True)
    p_dl.add_argument("--marker", required=True)
    p_dl.add_argument("--percent-min", type=int, default=0)
    p_dl.add_argument("--percent-max", type=int, default=100)

    p_tr = sub.add_parser("transcribe")
    p_tr.add_argument("--input", required=True)
    p_tr.add_argument("--cache-dir", required=True)
    p_tr.add_argument("--asr-repo", required=True)
    p_tr.add_argument("--align-repo", required=True)
    p_tr.add_argument("--language", default="ja")
    p_tr.add_argument("--output", required=True)

    args = parser.parse_args()
    if args.command == "download":
        cmd_download(args)
    elif args.command == "transcribe":
        cmd_transcribe(args)


if __name__ == "__main__":
    main()
