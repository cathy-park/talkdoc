import os
import sys
import subprocess
import json
import traceback
import time
import re

# [FIX] Prevent OpenMP Crash
os.environ["KMP_DUPLICATE_LIB_OK"] = "TRUE"

# [STT WORKER SCRIPT - VERBOSE DIAGNOSTIC EDITION]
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
    
    # Check for HF_TOKEN (Required for Pyannote 3.1)
    HF_TOKEN = os.environ.get("HF_TOKEN", "")

    # 1. Hardware Check (CUDA Verify)
    has_cuda = torch.cuda.is_available()
    device = "cuda" if has_cuda else "cpu"
    compute_type = "float16" if has_cuda else "float32"
    log(f"1. Hardware Check: Device={device}, Compute={compute_type} (RTX 4080 Mode: {has_cuda})")

    # 2. Loading WhisperX & Large-v3
    start_t = time.time()
    log(f"2. Loading WhisperX Model: {model_name}...")
    model = whisperx.load_model(model_name, device, compute_type=compute_type, language="ko")
    audio = whisperx.load_audio(audio_path)
    result = model.transcribe(audio, batch_size=16)
    log(f"Transcription Complete in {time.time()-start_t:.2f}s")
    
    # 3. Alignment Check (Point 3)
    log("3. Alignment: Starting word-level synchronization...")
    model_a, metadata = whisperx.load_align_model(language_code="ko", device=device)
    result = whisperx.align(result["segments"], model_a, metadata, audio, device, return_char_alignments=False)
    log("Alignment Complete: Word-level timestamps established.")
    
    del model_a; gc.collect(); torch.cuda.empty_cache()

    # 4. Pyannote 3.1 Diarization (Point 1, 2, 4)
    log("4. Diarization: Loading Pyannote 3.1 speaker clustering model...")
    diarize_model = whisperx.DiarizationPipeline(use_auth_token=HF_TOKEN, device=device)
    
    # User Request: min 2, max 5 (default), test forcing num_speakers=3 if needed
    min_spk = 2; max_spk = 5
    log(f"Diarization Config: min_speakers={min_spk}, max_speakers={max_spk}")
    
    diarize_segments = diarize_model(audio, min_speakers=min_spk, max_speakers=max_spk)
    result = whisperx.assign_word_speakers(diarize_segments, result)
    
    detected_speakers = set()
    for seg in result["segments"]:
        if "speaker" in seg: detected_speakers.add(seg["speaker"])
    log(f"Diarization Result: Total {len(detected_speakers)} speakers detected: {detected_speakers}")

    # 5. Save Results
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
    log("Job Complete. Final transcript saved.")
    sys.exit(0)
    
except Exception as e:
    log(f"CRITICAL ERROR: {e}")
    traceback.print_exc()
    sys.exit(1)
"""

with open("stt_worker.py", "w", encoding="utf-8") as f:
    f.write(WORKER_CODE)

from openai import OpenAI

class TalkToDocPipeline:
    def __init__(self, base_dir="data/jobs"):
        self.base_dir = base_dir
        self.client = OpenAI(base_url="http://localhost:11434/v1", api_key="ollama")
        os.makedirs(self.base_dir, exist_ok=True)

    def update_progress(self, job_id, progress, status=None):
        job_dir = os.path.join(self.base_dir, job_id)
        meta_path = os.path.join(job_dir, "meta.json")
        try:
            meta = {}
            if os.path.exists(meta_path):
                with open(meta_path, "r", encoding="utf-8") as f: meta = json.load(f)
            meta["progress"] = progress
            if status: meta["status"] = status
            with open(meta_path, "w", encoding="utf-8") as f:
                json.dump(meta, f, ensure_ascii=False, indent=2)
        except: pass

    def transcribe_full(self, audio_path, job_id):
        job_dir = os.path.join(self.base_dir, job_id)
        try:
            self.update_progress(job_id, 20, "transcribing")
            processed_audio = os.path.join(job_dir, "audio_processed.wav")
            
            # Use noise reduction for better diarization
            ffmpeg_cmd = [
                "ffmpeg", "-y", "-i", audio_path, 
                "-af", "afftdn,loudnorm", 
                "-ar", "16000", "-ac", "1", 
                processed_audio
            ]
            subprocess.run(ffmpeg_cmd, check=True, capture_output=True)
            self.update_progress(job_id, 40)

            result_json = os.path.join(job_dir, "transcript_raw.json")
            env = os.environ.copy()
            
            # [EXECUTE] Run Diagnostic Worker
            process = subprocess.run(
                [sys.executable, "stt_worker.py", processed_audio, "large-v3", result_json], 
                env=env, capture_output=True, text=True
            )
            
            # Show worker log in backend log
            print(process.stdout)
            if process.returncode != 0: 
                print(process.stderr)
                raise Exception("STT Failed")

            self.update_progress(job_id, 75, "transcribed")
            with open(result_json, "r", encoding="utf-8") as f: segments = json.load(f)
            full_text = "\n".join([f"{s['speaker']}: {s['text']}" for s in segments])
            self.structure(full_text, job_id)
            
        except Exception as e:
            traceback.print_exc()
            self.update_progress(job_id, 0, "failed_transcription")

    def structure(self, text, job_id):
        self.update_progress(job_id, 85, "structuring")
        job_dir = os.path.join(self.base_dir, job_id)
        clean_text = text[:10000].strip()
        if not clean_text:
            self.update_progress(job_id, 75, "summary_failed")
            return

        prompt = f"다음 회의록을 분석하여 주제, 요약, 키워드를 JSON으로 답변하세요.\n\n회의록:\n{clean_text}"
        try:
            response = self.client.chat.completions.create(
                model="llama3",
                messages=[{"role": "user", "content": prompt}],
                temperature=0.1,
                response_format={"type": "json_object"}
            )
            raw_output = response.choices[0].message.content.strip()
            
            data = None
            try: data = json.loads(raw_output)
            except:
                json_match = re.search(r'(\{.*\})', raw_output, re.DOTALL)
                if json_match:
                    try: data = json.loads(json_match.group(1))
                    except: pass
            
            if not data: data = {"topic": "회의 분석 결과", "summary": [raw_output[:1000]], "keywords": ["분석"]}
            with open(os.path.join(job_dir, "structured_minutes.json"), "w", encoding="utf-8") as f:
                json.dump(data, f, ensure_ascii=False, indent=2)
            self.update_progress(job_id, 100, "structured")
        except Exception as e:
            self.update_progress(job_id, 100, "structured")
