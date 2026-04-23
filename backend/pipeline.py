import os
import sys
import subprocess
import json
import traceback
import time
import re
import requests

# [PATH FIX] Get the absolute path of the current directory (backend/)
CURRENT_DIR = os.path.dirname(os.path.abspath(__file__))
os.environ["KMP_DUPLICATE_LIB_OK"] = "TRUE"

# [STT WORKER SCRIPT] - Integrated Diagnostic & Absolute Path Support
WORKER_CODE = """
import os
import sys
import json
import traceback
import torch
import whisperx
import gc
import time

os.environ["KMP_DUPLICATE_LIB_OK"] = "TRUE"

def log(msg):
    print(f"[LOG] {msg}", flush=True)

try:
    audio_path = sys.argv[1]
    model_name = sys.argv[2]
    output_path = sys.argv[3]
    HF_TOKEN = os.environ.get("HF_TOKEN", "")

    # 1. Hardware Check
    device = "cuda" if torch.cuda.is_available() else "cpu"
    compute_type = "float16" if device == "cuda" else "float32"
    log(f"1. Hardware: {device} ({compute_type})")

    # 2. Transcription
    log(f"2. Transcribing with {model_name}...")
    model = whisperx.load_model(model_name, device, compute_type=compute_type, language="ko")
    audio = whisperx.load_audio(audio_path)
    result = model.transcribe(audio, batch_size=16)
    
    # 3. Alignment
    log("3. Aligning...")
    model_a, metadata = whisperx.load_align_model(language_code="ko", device=device)
    result = whisperx.align(result["segments"], model_a, metadata, audio, device, return_char_alignments=False)
    del model_a; gc.collect(); torch.cuda.empty_cache()

    # 4. Diarization (Pyannote 3.1)
    log("4. Diarizing...")
    diarize_model = whisperx.DiarizationPipeline(use_auth_token=HF_TOKEN, device=device)
    diarize_segments = diarize_model(audio, min_speakers=2, max_speakers=5)
    result = whisperx.assign_word_speakers(diarize_segments, result)
    
    # 5. Result Extraction
    formatted = []
    for seg in result["segments"]:
        formatted.append({
            "speaker": seg.get("speaker", "Unknown"),
            "start": round(seg["start"], 2),
            "end": round(seg["end"], 2),
            "text": seg["text"].strip()
        })

    with open(output_path, "w", encoding="utf-8") as f:
        json.dump(formatted, f, ensure_ascii=False, indent=2)
    log("Success.")
    sys.exit(0)
    
except Exception as e:
    log(f"FAIL: {e}")
    traceback.print_exc()
    sys.exit(1)
"""

# Write worker file in the same directory as pipeline.py
WORKER_PATH = os.path.join(CURRENT_DIR, "stt_worker.py")
with open(WORKER_PATH, "w", encoding="utf-8") as f:
    f.write(WORKER_CODE)

class TalkToDocPipeline:
    def __init__(self, base_dir="data/jobs"):
        # Ensure base_dir is absolute
        if not os.path.isabs(base_dir):
            self.base_dir = os.path.abspath(os.path.join(CURRENT_DIR, "..", base_dir))
        else:
            self.base_dir = base_dir
        
        self.ollama_url = "http://localhost:11434/api/generate"
        os.makedirs(self.base_dir, exist_ok=True)

    def update_progress(self, job_id, progress, status=None, failure_reason=None):
        job_dir = os.path.join(self.base_dir, job_id)
        meta_path = os.path.join(job_dir, "meta.json")
        try:
            meta = {}
            if os.path.exists(meta_path):
                with open(meta_path, "r", encoding="utf-8") as f: meta = json.load(f)
            meta["progress"] = progress
            if status: meta["status"] = status
            if failure_reason: meta["failure_reason"] = failure_reason
            with open(meta_path, "w", encoding="utf-8") as f:
                json.dump(meta, f, ensure_ascii=False, indent=2)
        except: pass

    def transcribe_full(self, audio_path, job_id):
        # [FIX] Ensure absolute path for input audio
        audio_path = os.path.abspath(audio_path)
        job_dir = os.path.join(self.base_dir, job_id)
        
        try:
            self.update_progress(job_id, 20, "transcribing")
            processed_audio = os.path.join(job_dir, "audio_processed.wav")
            
            # Pre-processing
            ffmpeg_cmd = ["ffmpeg", "-y", "-i", audio_path, "-af", "afftdn,loudnorm", "-ar", "16000", "-ac", "1", processed_audio]
            subprocess.run(ffmpeg_cmd, check=True, capture_output=True)
            self.update_progress(job_id, 40)

            result_json = os.path.join(job_dir, "transcript_raw.json")
            
            # [FIX] Use absolute path for stt_worker.py and sys.executable
            process = subprocess.run(
                [sys.executable, WORKER_PATH, processed_audio, "large-v3", result_json],
                capture_output=True, text=True, cwd=CURRENT_DIR
            )
            
            print(process.stdout)
            if process.returncode != 0: 
                print(f"Subprocess Error: {process.stderr}")
                raise Exception(f"STT Worker failed with exit code {process.returncode}")

            self.update_progress(job_id, 75, "transcribed")
            with open(result_json, "r", encoding="utf-8") as f: segments = json.load(f)
            full_text = "\n".join([f"{s['speaker']}: {s['text']}" for s in segments])
            self.structure(full_text, job_id)
            
        except Exception as e:
            traceback.print_exc()
            self.update_progress(job_id, 0, "failed_transcription", failure_reason=str(e))

    def structure(self, text, job_id):
        self.update_progress(job_id, 85, "structuring")
        job_dir = os.path.join(self.base_dir, job_id)
        clean_text = text[:8000].strip()
        
        if not clean_text:
            self.update_progress(job_id, 100, "summary_failed", failure_reason="Empty transcript.")
            return

        prompt = (
            "다음 IT 회의록을 분석하여 JSON 형식으로만 답변하세요. "
            "반드시 {'topic': '주제', 'summary': ['항목1', '항목2'], 'keywords': ['키워드']} 형식을 지키세요.\\n\\n"
            f"회의록:\\n{clean_text}"
        )
        
        try:
            payload = {"model": "llama3", "prompt": prompt, "stream": False, "format": "json"}
            response = requests.post(self.ollama_url, json=payload, timeout=90)
            
            if response.status_code != 200:
                raise Exception(f"Ollama server error ({response.status_code})")
            
            result = response.json()
            raw_output = result.get("response", "").strip()
            data = json.loads(raw_output)
            
            with open(os.path.join(job_dir, "structured_minutes.json"), "w", encoding="utf-8") as f:
                json.dump(data, f, ensure_ascii=False, indent=2)
            self.update_progress(job_id, 100, "structured")
            
        except Exception as e:
            data = {"topic": "회의 기록 (자동 요약 실패)", "summary": [f"Error: {str(e)}"], "keywords": ["오류"]}
            with open(os.path.join(job_dir, "structured_minutes.json"), "w", encoding="utf-8") as f:
                json.dump(data, f, ensure_ascii=False, indent=2)
            self.update_progress(job_id, 100, "summary_failed", failure_reason=str(e))
