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


def emit_progress(stage: str, downloaded_bytes: int, total_bytes: int, percent: int, status: str = "downloading", error=None):
    payload = {
        "type": "progress",
        "status": status,
        "stage": stage,
        "downloadedBytes": int(downloaded_bytes),
        "totalBytes": int(total_bytes),
        "percent": int(max(0, min(100, percent))),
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


def cmd_download(args):
    from huggingface_hub import snapshot_download

    cache_dir = Path(args.cache_dir)
    cache_dir.mkdir(parents=True, exist_ok=True)
    marker_path = Path(args.marker)
    marker_path.parent.mkdir(parents=True, exist_ok=True)

    # Approximate total size hints for smooth progress when HF doesn't expose a single Content-Length
    asr_hint_bytes = int(1620 * 1024 * 1024)
    align_hint_bytes = int(1180 * 1024 * 1024)
    total_hint_bytes = asr_hint_bytes + align_hint_bytes

    stop_event = threading.Event()
    current_stage = {"label": "1/2 anime-whisper"}
    base_bytes = get_dir_size(cache_dir)

    p_min = int(args.percent_min)
    p_max = int(args.percent_max)
    p_span = max(1, p_max - p_min)

    def scale_pct(raw_frac: float) -> int:
        clamped = max(0.0, min(0.99, raw_frac))
        return int(p_min + clamped * p_span)

    def poll_size():
        while not stop_event.is_set():
            cur_bytes = get_dir_size(cache_dir)
            delta = max(0, cur_bytes - base_bytes)
            pct = scale_pct(delta / max(1, total_hint_bytes)) if delta > 0 else p_min
            emit_progress(current_stage["label"], delta, total_hint_bytes, pct)
            time.sleep(1.0)

    monitor = threading.Thread(target=poll_size, daemon=True)
    monitor.start()

    try:
        emit_progress("1/2 anime-whisper", 0, total_hint_bytes, p_min)
        snapshot_download(
            repo_id=args.asr_repo,
            cache_dir=str(cache_dir),
            resume_download=True,
        )

        current_stage["label"] = "2/2 Wav2Vec2"
        after_asr = max(0, get_dir_size(cache_dir) - base_bytes)
        pct_mid = max(scale_pct(0.55), scale_pct(after_asr / max(1, total_hint_bytes)))
        emit_progress("2/2 Wav2Vec2", after_asr, total_hint_bytes, pct_mid)

        snapshot_download(
            repo_id=args.align_repo,
            cache_dir=str(cache_dir),
            resume_download=True,
        )

        final_bytes = get_dir_size(cache_dir)
        marker_data = {
            "asrRepo": args.asr_repo,
            "alignRepo": args.align_repo,
            "cacheDir": str(cache_dir),
            "sizeBytes": final_bytes,
            "installedAt": int(time.time()),
        }
        marker_path.write_text(json.dumps(marker_data, indent=2), encoding="utf-8")

        stop_event.set()
        monitor.join(timeout=2.0)
        emit_progress("Done", final_bytes, final_bytes, 100, status="done")
    except Exception as exc:
        stop_event.set()
        monitor.join(timeout=2.0)
        emit_progress(current_stage["label"], 0, total_hint_bytes, 0, status="error", error=str(exc))
        sys.exit(1)


def pick_device():
    import torch

    if torch.cuda.is_available():
        return "cuda", torch.float16
    if getattr(torch.backends, "mps", None) and torch.backends.mps.is_available():
        # WhisperX wav2vec2 alignment is safest on cpu when running on Apple Silicon
        return "cpu", torch.float32
    return "cpu", torch.float32


def run_stage1_transcription(wav_path: str, asr_repo: str, cache_dir: str, language: str, device: str, torch_dtype):
    from transformers import pipeline

    os.environ["HF_HOME"] = cache_dir
    pipe = pipeline(
        "automatic-speech-recognition",
        model=asr_repo,
        torch_dtype=torch_dtype,
        device=0 if device == "cuda" else -1,
        model_kwargs={"cache_dir": cache_dir},
    )

    gen_kwargs = {}
    lang = (language or "").strip().lower()
    if lang and lang != "auto":
        gen_kwargs["language"] = lang
    else:
        gen_kwargs["language"] = "japanese"
    gen_kwargs["task"] = "transcribe"

    result = pipe(
        wav_path,
        chunk_length_s=30,
        batch_size=4 if device == "cuda" else 1,
        return_timestamps=True,
        generate_kwargs=gen_kwargs,
    )

    chunks = result.get("chunks") or []
    segments = []
    for ch in chunks:
        ts = ch.get("timestamp") or (0.0, 0.0)
        start = float(ts[0]) if ts[0] is not None else 0.0
        end = float(ts[1]) if ts[1] is not None else start + 0.5
        text = str(ch.get("text") or "").strip()
        if text:
            segments.append({"start": start, "end": max(start, end), "text": text})

    if not segments and result.get("text"):
        segments.append({"start": 0.0, "end": 0.0, "text": str(result["text"]).strip()})

    return segments, (gen_kwargs.get("language") or "ja")


def cmd_transcribe(args):
    import whisperx

    device, torch_dtype = pick_device()
    lang = (args.language or "ja").strip().lower()
    align_lang = "ja" if lang in ("", "auto", "japanese", "ja") else lang

    # Stage 1: anime-whisper transcription
    raw_segments, _ = run_stage1_transcription(
        wav_path=args.input,
        asr_repo=args.asr_repo,
        cache_dir=args.cache_dir,
        language=lang,
        device=device,
        torch_dtype=torch_dtype,
    )

    if not raw_segments:
        out = {"text": "", "segments": [], "model": "anime-whisper-aligned", "engine": "whisperx"}
        Path(args.output).write_text(json.dumps(out, ensure_ascii=False), encoding="utf-8")
        return

    # Stage 2: Japanese Wav2Vec2 forced alignment via WhisperX
    try:
        audio = whisperx.load_audio(args.input)
        align_model, metadata = whisperx.load_align_model(
            language_code=align_lang,
            device=device,
            model_name=args.align_repo,
            model_dir=args.cache_dir,
        )
        aligned = whisperx.align(
            raw_segments,
            align_model,
            metadata,
            audio,
            device,
            return_char_alignments=False,
        )
        aligned_segments = aligned.get("segments") or raw_segments
    except Exception as align_err:
        # Fall back to Stage 1 timestamps if alignment fails on a short/noisy clip
        print(f"Warning: WhisperX alignment failed, using Stage 1 timestamps: {align_err}", file=sys.stderr)
        aligned_segments = raw_segments

    segments = []
    for seg in aligned_segments:
        text = str(seg.get("text") or "").strip()
        if not text:
            continue
        start = float(seg.get("start") or 0.0)
        end = float(seg.get("end") or start)
        segments.append({
            "start": round(start, 3),
            "end": round(max(start, end), 3),
            "text": text,
        })

    out = {
        "text": " ".join(s["text"] for s in segments),
        "segments": segments,
        "model": "anime-whisper-aligned",
        "engine": "whisperx",
    }
    Path(args.output).write_text(json.dumps(out, ensure_ascii=False), encoding="utf-8")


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
