import os
import sys
import json
import time

# Prevent Mac Threading Crash
os.environ["KMP_DUPLICATE_LIB_OK"] = "TRUE"
os.environ["OMP_NUM_THREADS"] = "1"

try:
    from faster_whisper import WhisperModel
    
    # 1. Find a sample audio file from data/jobs
    JOBS_DIR = "data/jobs"
    sample_audio = None
    for job_id in os.listdir(JOBS_DIR):
        job_path = os.path.join(JOBS_DIR, job_id)
        if os.path.isdir(job_path):
            for f in os.listdir(job_path):
                if f.startswith("audio") and f.endswith((".wav", ".webm", ".m4a")):
                    sample_audio = os.path.join(job_path, f)
                    break
        if sample_audio: break

    if not sample_audio:
        print("Error: No sample audio found in data/jobs")
        sys.exit(1)

    print(f"Testing with: {sample_audio}\n")

    models = ["tiny", "base", "small"]
    results = {}

    for m_name in models:
        print(f"--- Running {m_name} model ---")
        model = WhisperModel(m_name, device="cpu", compute_type="float32")
        segments, info = model.transcribe(
            sample_audio,
            beam_size=5,
            temperature=0,
            language="ko",
            initial_prompt="이 회의는 한국어로 진행되며, IT 서비스 기획과 개발에 대한 논의입니다. 존댓말을 사용합니다."
        )
        
        lines = []
        for i, s in enumerate(segments):
            lines.append(s.text.strip())
            if i >= 19: break
        results[m_name] = lines

    print("\n" + "="*50)
    print("STT QUALITY COMPARISON (First 20 lines)")
    print("="*50)
    
    for m_name in models:
        print(f"\n[MODEL: {m_name}]")
        for i, line in enumerate(results[m_name]):
            print(f"{i+1}. {line}")

except Exception as e:
    print(f"Test Failed: {e}")
