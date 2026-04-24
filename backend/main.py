import os
import shutil
import json
import traceback
import datetime
import uuid
import sys
from fastapi import FastAPI, UploadFile, File, BackgroundTasks, HTTPException
from fastapi.middleware.cors import CORSMiddleware
from fastapi.staticfiles import StaticFiles
from fastapi.responses import FileResponse

# Path setup
BASE_DIR_PATH = os.path.dirname(os.path.abspath(__file__))
PARENT_DIR_PATH = os.path.dirname(BASE_DIR_PATH)
JOBS_DIR = os.path.join(PARENT_DIR_PATH, "data/jobs")
os.makedirs(JOBS_DIR, exist_ok=True)

app = FastAPI()

app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_methods=["*"],
    allow_headers=["*"],
)

sys.path.append(BASE_DIR_PATH)
from pipeline import TalkToDocPipeline
_pipeline = TalkToDocPipeline(base_dir=JOBS_DIR)

STATUS_MAP = {
    "uploaded": "업로드 완료", "transcribing": "텍스트 변환 중", 
    "structuring": "요약 생성 중", "structured": "분석 완료",
    "failed_transcription": "텍스트 변환 실패", "summary_failed": "요약 생성 실패"
}

AUDIO_EXTENSIONS = [".webm", ".m4a", ".mp3", ".wav"]


def _find_audio_path(job_dir):
    for ext in AUDIO_EXTENSIONS:
        path = os.path.join(job_dir, f"audio{ext}")
        if os.path.exists(path):
            return path
    return None


def _listify(value):
    if isinstance(value, list):
        return [str(item).strip() for item in value if str(item).strip()]
    if isinstance(value, str) and value.strip():
        return [value.strip()]
    return []


def _normalize_minutes(data):
    data = data or {}
    purpose = str(
        data.get("purpose")
        or data.get("meeting_purpose")
        or data.get("objective")
        or ""
    ).strip()
    topic = str(data.get("topic") or "").strip()
    if not purpose and topic:
        purpose = f"{topic} 관련 논의 및 결정 사항 정리"

    return {
        "purpose": purpose,
        "brief_summary": _listify(data.get("brief_summary") or data.get("summary")),
        "discussion_points": _listify(data.get("discussion_points") or data.get("main_points")),
        "decisions": _listify(data.get("decisions")),
        "action_items": _listify(data.get("action_items") or data.get("tasks")),
        "risks": _listify(data.get("risks") or data.get("open_issues") or data.get("issues")),
        "keywords": _listify(data.get("keywords")),
    }


def _get_duration_seconds(segments):
    max_end = 0
    for seg in segments or []:
        try:
            max_end = max(max_end, float(seg.get("end") or 0))
        except Exception:
            continue
    return round(max_end, 2) if max_end else None


def _build_download_name(original_filename, audio_path):
    base_name = os.path.basename(original_filename or "talkdoc_audio")
    stem, ext = os.path.splitext(base_name)
    source_ext = os.path.splitext(audio_path)[1] if audio_path else ext
    final_ext = source_ext or ext or ".webm"
    if stem.lower().startswith("rec_"):
        stem = "talkdoc_recording"
    return f"{stem}{final_ext}"


def get_job_data(job_id):
    job_dir = os.path.join(JOBS_DIR, job_id)
    meta_path = os.path.join(job_dir, "meta.json")
    if not os.path.exists(meta_path): return None
    try:
        with open(meta_path, "r", encoding="utf-8") as f: meta = json.load(f)
        meta["status_kr"] = STATUS_MAP.get(meta["status"], meta["status"])
        
        # [ROBUSTNESS] Ensure filename is never undefined
        if not meta.get("original_filename"):
            meta["original_filename"] = f"미팅_{job_id}"

        meta["speaker_names"] = meta.get("speaker_names") or {}
        meta["created_at"] = meta.get("date")
        raw_path = os.path.join(job_dir, "transcript_raw.json")
        segments = []
        if os.path.exists(raw_path):
            with open(raw_path, "r", encoding="utf-8") as f:
                segments = json.load(f)
            meta["segments_raw"] = segments
        m_path = os.path.join(job_dir, "structured_minutes.json")
        if os.path.exists(m_path):
            with open(m_path, "r", encoding="utf-8") as f:
                meta["structured"] = _normalize_minutes(json.load(f))
        else:
            meta["structured"] = _normalize_minutes({})
        if not meta.get("duration_seconds"):
            meta["duration_seconds"] = _get_duration_seconds(segments)
        audio_path = _find_audio_path(job_dir)
        if audio_path:
            meta["audio_url"] = f"/api/jobs/{job_id}/audio"
            meta["audio_download_url"] = f"/api/jobs/{job_id}/audio/download"
            meta["audio_filename"] = _build_download_name(meta.get("original_filename"), audio_path)
        return meta
    except: return None

@app.post("/api/upload")
async def upload_audio(background_tasks: BackgroundTasks, file: UploadFile = File(...)):
    job_id = f"job_{uuid.uuid4().hex[:8]}"
    job_dir = os.path.join(JOBS_DIR, job_id)
    os.makedirs(job_dir, exist_ok=True)
    
    ext = os.path.splitext(file.filename)[1] or ".webm"
    audio_path = os.path.join(job_dir, f"audio{ext}")
    with open(audio_path, "wb") as buffer: shutil.copyfileobj(file.file, buffer)
    
    source = "record" if file.filename.startswith("rec_") else "upload"
    
    meta = {
        "job_id": job_id, "original_filename": file.filename or f"Recording_{job_id}",
        "date": datetime.datetime.now().strftime("%Y-%m-%d %H:%M"),
        "status": "uploaded", "audio_url": f"/api/jobs/{job_id}/audio",
        "progress": 10,
        "source": source
    }
    meta_path = os.path.join(job_dir, "meta.json")
    with open(meta_path, "w", encoding="utf-8") as f: json.dump(meta, f, ensure_ascii=False, indent=2)
    
    background_tasks.add_task(_pipeline.transcribe_full, audio_path, job_id)
    return {"success": True, "job_id": job_id}

@app.get("/api/recent")
async def get_recent_meetings():
    all_jobs = []
    if os.path.exists(JOBS_DIR):
        for job_id in os.listdir(JOBS_DIR):
            job_path = os.path.join(JOBS_DIR, job_id)
            if os.path.isdir(job_path):
                data = get_job_data(job_id)
                if data: all_jobs.append(data)
    all_jobs.sort(key=lambda x: x.get("date", ""), reverse=True)
    return all_jobs

@app.get("/api/status/{job_id}")
async def get_status(job_id: str):
    data = get_job_data(job_id)
    if not data: return {"status": "not_found", "message": f"Job ID {job_id} not found."}
    return data

@app.post("/api/jobs/{job_id}/transcript")
async def update_transcript(job_id: str, data: dict):
    job_dir = os.path.join(JOBS_DIR, job_id)
    path = os.path.join(job_dir, "transcript_raw.json")
    if os.path.exists(path):
        with open(path, "w", encoding="utf-8") as f:
            json.dump(data["segments"], f, ensure_ascii=False, indent=2)
        meta_path = os.path.join(job_dir, "meta.json")
        if os.path.exists(meta_path):
            with open(meta_path, "r", encoding="utf-8") as f:
                meta = json.load(f)
            if isinstance(data.get("speaker_names"), dict):
                meta["speaker_names"] = data["speaker_names"]
            meta["duration_seconds"] = _get_duration_seconds(data.get("segments"))
            with open(meta_path, "w", encoding="utf-8") as f:
                json.dump(meta, f, ensure_ascii=False, indent=2)
        return {"success": True}
    return {"success": False}

@app.post("/api/jobs/{job_id}/retry-summary")
async def retry_summary(job_id: str, background_tasks: BackgroundTasks):
    job_dir = os.path.join(JOBS_DIR, job_id)
    raw_path = os.path.join(job_dir, "transcript_raw.json")
    if not os.path.exists(raw_path): 
        raise HTTPException(status_code=400, detail="No transcript found.")
    
    try:
        with open(raw_path, "r", encoding="utf-8") as f:
            segments = json.load(f)
        
        if not segments:
            raise HTTPException(status_code=400, detail="Transcript is empty.")

        # Robust text extraction
        full_text = "\n".join([
            f"{s.get('speaker', 'Unknown')}: {s.get('text', '')}" 
            for s in segments if s.get('text')
        ])
        
        if not full_text.strip():
            raise HTTPException(status_code=400, detail="No text content in transcript.")

        _pipeline.update_progress(job_id, 80, "structuring")
        # [IMPROVEMENT] Use higher temperature for diversity during retry
        background_tasks.add_task(_pipeline.structure, job_id, full_text, temperature=0.7)
        return {"success": True}
    except Exception as e:
        traceback.print_exc()
        raise HTTPException(status_code=500, detail=str(e))


@app.post("/api/jobs/{job_id}/retry-transcription")
async def retry_transcription(job_id: str, background_tasks: BackgroundTasks):
    job_dir = os.path.join(JOBS_DIR, job_id)
    audio_path = _find_audio_path(job_dir)
    if not audio_path:
        raise HTTPException(status_code=404, detail="No audio file found.")

    _pipeline.update_progress(job_id, 5, "uploaded")
    background_tasks.add_task(_pipeline.transcribe_full, audio_path, job_id)
    return {"success": True}

@app.post("/api/jobs/{job_id}/rename")
async def rename_job(job_id: str, payload: dict):
    new_name = payload.get("new_name")
    if not new_name: raise HTTPException(status_code=400, detail="New name required")
    job_dir = os.path.join(JOBS_DIR, job_id)
    meta_path = os.path.join(job_dir, "meta.json")
    if not os.path.exists(meta_path): raise HTTPException(status_code=404, detail="Job not found")
    with open(meta_path, "r", encoding="utf-8") as f: meta = json.load(f)
    meta["original_filename"] = new_name
    with open(meta_path, "w", encoding="utf-8") as f:
        json.dump(meta, f, ensure_ascii=False, indent=2)
    return {"success": True}

@app.delete("/api/jobs/{job_id}")
async def delete_job(job_id: str):
    job_dir = os.path.join(JOBS_DIR, job_id)
    if not os.path.isdir(job_dir):
        raise HTTPException(status_code=404, detail="Job not found")
    
    print(f"[DEBUG] Attempting to delete job directory: {job_dir}")
    
    # [ROBUSTNESS] Retry mechanism for Windows file locks
    import time
    max_retries = 5
    for i in range(max_retries):
        try:
            # On Windows, we sometimes need to wait for file handles from FileResponse etc. to clear
            shutil.rmtree(job_dir)
            print(f"[DEBUG] Successfully deleted job: {job_id}")
            return {"success": True}
        except PermissionError as e:
            print(f"[DEBUG] PermissionError on attempt {i+1}: {e}. Retrying...")
            time.sleep(0.5) 
        except Exception as e:
            print(f"[ERROR] Deletion failed on attempt {i+1}: {type(e).__name__}: {e}")
            if i == max_retries - 1:
                break
            time.sleep(0.5)
            
    try:
        # Final attempt with ignore_errors as a last resort
        if os.path.exists(job_dir):
            shutil.rmtree(job_dir, ignore_errors=True)
            # Check if it actually worked
            if not os.path.exists(job_dir):
                print(f"[DEBUG] Successfully deleted job (force) : {job_id}")
                return {"success": True}
            else:
                raise Exception("Directory still exists after force delete")
    except Exception as e:
        print(f"[CRITICAL] Final deletion attempt failed: {e}")
        raise HTTPException(status_code=500, detail=f"Failed to delete job: {str(e)}")

@app.get("/api/jobs/{job_id}/audio")
async def get_audio(job_id: str):
    job_dir = os.path.join(JOBS_DIR, job_id)
    path = _find_audio_path(job_dir)
    if path:
        return FileResponse(path)
    raise HTTPException(status_code=404, detail="Audio file not found.")


@app.get("/api/jobs/{job_id}/audio/download")
async def download_audio(job_id: str):
    data = get_job_data(job_id)
    if not data:
        raise HTTPException(status_code=404, detail="Job not found.")
    path = _find_audio_path(os.path.join(JOBS_DIR, job_id))
    if not path:
        raise HTTPException(status_code=404, detail="Audio file not found.")
    return FileResponse(
        path,
        filename=data.get("audio_filename") or os.path.basename(path),
        media_type="application/octet-stream",
    )

FRONTEND_PATH = os.path.join(PARENT_DIR_PATH, "frontend")
if os.path.exists(FRONTEND_PATH):
    app.mount("/", StaticFiles(directory=FRONTEND_PATH, html=True), name="frontend")

if __name__ == "__main__":
    import uvicorn
    uvicorn.run("main:app", host="0.0.0.0", port=8000, reload=True)
