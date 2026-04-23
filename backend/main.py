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
    "failed_transcription": "텍스트 변환 실패", "failed_structuring": "요약 생성 실패"
}

def get_job_data(job_id):
    job_dir = os.path.join(JOBS_DIR, job_id)
    meta_path = os.path.join(job_dir, "meta.json")
    if not os.path.exists(meta_path): return None
    try:
        with open(meta_path, "r", encoding="utf-8") as f: meta = json.load(f)
        meta["status_kr"] = STATUS_MAP.get(meta["status"], meta["status"])
        
        raw_path = os.path.join(job_dir, "transcript_raw.json")
        if os.path.exists(raw_path):
            with open(raw_path, "r", encoding="utf-8") as f: meta["segments_raw"] = json.load(f)
        m_path = os.path.join(job_dir, "structured_minutes.json")
        if os.path.exists(m_path):
            with open(m_path, "r", encoding="utf-8") as f: meta["structured"] = json.load(f)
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
    
    # [FIX] Distinguish between record and upload for icons
    source = "record" if file.filename.startswith("rec_") else "upload"
    
    meta = {
        "job_id": job_id, "original_filename": file.filename,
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
            if os.path.isdir(os.path.join(JOBS_DIR, job_id)):
                data = get_job_data(job_id)
                if data: all_jobs.append(data)
    all_jobs.sort(key=lambda x: x.get("date", ""), reverse=True)
    return all_jobs

@app.get("/api/status/{job_id}")
async def get_status(job_id: str):
    data = get_job_data(job_id)
    if not data: return {"status": "not_found", "message": f"Job ID {job_id} not found."}
    return data

@app.post("/api/jobs/{job_id}/retry-summary")
async def retry_summary(job_id: str, background_tasks: BackgroundTasks):
    job_dir = os.path.join(JOBS_DIR, job_id)
    raw_path = os.path.join(job_dir, "transcript_raw.json")
    if not os.path.exists(raw_path): raise HTTPException(status_code=400, detail="No transcript found to retry summary.")
    
    with open(raw_path, "r", encoding="utf-8") as f:
        segments = json.load(f)
    
    full_text = "\n".join([s["text"] for s in segments])
    _pipeline.update_progress(job_id, 80, "structuring")
    background_tasks.add_task(_pipeline.structure, full_text, job_id)
    # Background task should update progress to 100 once done
    return {"success": True}

@app.post("/api/jobs/{job_id}/retry-stt")
async def retry_stt(job_id: str, background_tasks: BackgroundTasks):
    job_dir = os.path.join(JOBS_DIR, job_id)
    # Find original audio
    audio_path = None
    for ext in [".webm", ".m4a", ".mp3", ".wav"]:
        path = os.path.join(job_dir, f"audio{ext}")
        if os.path.exists(path): 
            audio_path = path
            break
    if not audio_path: return {"success": False, "error": "No original audio found"}
    
    _pipeline.update_progress(job_id, 0, "transcribing")
    background_tasks.add_task(_pipeline.transcribe_full, audio_path, job_id)
    return {"success": True}

@app.delete("/api/jobs/{job_id}")
async def delete_job(job_id: str):
    job_dir = os.path.join(JOBS_DIR, job_id)
    if os.path.exists(job_dir):
        shutil.rmtree(job_dir, ignore_errors=True)
        return {"success": True}
    return {"success": False}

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

@app.get("/api/jobs/{job_id}/audio")
async def get_audio(job_id: str):
    job_dir = os.path.join(JOBS_DIR, job_id)
    for ext in [".webm", ".m4a", ".mp3", ".wav"]:
        path = os.path.join(job_dir, f"audio{ext}")
        if os.path.exists(path): return FileResponse(path)
    return None

FRONTEND_PATH = os.path.join(PARENT_DIR_PATH, "frontend")
if os.path.exists(FRONTEND_PATH):
    app.mount("/", StaticFiles(directory=FRONTEND_PATH, html=True), name="frontend")

if __name__ == "__main__":
    import uvicorn
    # [FIX] Open to all interfaces for remote access from iMac
    uvicorn.run("main:app", host="0.0.0.0", port=8000, reload=False)
