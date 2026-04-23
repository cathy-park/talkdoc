// TALKDOC Professional Workspace Edition v10.23 - Distributed Architecture Edition
(function() {
    const getEl = (id) => document.getElementById(id);
    
    // [FIX] Auto-detect backend based on access URL
    const DESKTOP_IP = "192.168.0.43";
    const API_BASE = window.location.hostname === "localhost" ? `http://${DESKTOP_IP}:8000` : `http://${window.location.host}`;

    const STATUS_MAP = {
        "uploaded": "업로드 완료", "transcribing": "텍스트 변환 중", "transcribed": "텍스트 완료",
        "structuring": "요약 생성 중", "structured": "분석 완료",
        "failed_transcription": "텍스트 변환 실패", "summary_failed": "요약 생성 실패"
    };

    const STATUS_STYLE_MAP = {
        "structured": "st-v9-complete", "transcribed": "st-v9-complete",
        "transcribing": "st-v9-processing", "structuring": "st-v9-processing",
        "uploaded": "st-v9-processing", "failed_transcription": "st-v9-failed", "summary_failed": "st-v9-failed"
    };

    let currentJobId = null;
    let pollInterval = null;
    let mediaRecorder;
    let audioChunks = [];
    let startTime;
    let timerInterval;

    function showView(viewId) {
        window.currentActiveView = viewId;
        document.querySelectorAll('.view-v9').forEach(v => v.classList.add('hidden'));
        getEl(viewId)?.classList.remove('hidden');
        document.querySelectorAll('.nav-btn-v9').forEach(btn => btn.classList.remove('active'));
        if (viewId === 'home-view') getEl('nav-home')?.classList.add('active');
        if (viewId === 'archive-view') getEl('nav-list')?.classList.add('active');
    }

    async function fetchHistory() {
        try {
            const res = await fetch(`${API_BASE}/api/recent`);
            const data = await res.json();
            const homeRecentList = getEl('home-recent-list');
            if (homeRecentList) homeRecentList.innerHTML = data.slice(0, 5).map(item => renderListItem(item)).join('') || '<p style="opacity:0.3; padding:40px;">기록이 없습니다.</p>';
            const archiveList = getEl('archive-full-list');
            if (archiveList) {
                getEl('meeting-count-total').innerText = `${data.length}건`;
                archiveList.innerHTML = data.map(item => renderListItem(item)).join('');
            }
        } catch(e) { console.error("API connect fail", e); }
    }

    function renderListItem(item) {
        const dur = (item.segments_raw && item.segments_raw.length > 0) ? `${Math.floor(item.segments_raw[item.segments_raw.length-1].end / 60)}분 ${Math.floor(item.segments_raw[item.segments_raw.length-1].end % 60)}초` : '대기 중';
        const badgeStyle = STATUS_STYLE_MAP[item.status] || "";
        // [FIX] Precise Icon Selection using Source field
        const isRec = item.source === "record";
        return `
        <div class="archive-item-v9" onclick="window.handleRowClick(event, '${item.job_id}')">
            <div class="icon-circle-v9 ${isRec ? 'bg-rec-v9' : 'bg-upload-v9'}"><svg class="icon-v9-white" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5">${isRec ? '<path d="M12 1a3 3 0 00-3 3v8a3 3 0 006 0V4a3 3 0 00-3-3z"/><path d="M19 10v2a7 7 0 01-14 0v-2"/>' : '<path d="M21 15v4a2 2 0 01-2 2H5a2 2 0 01-2-2v-4M17 8l-5-5-5 5M12 3v12"/>'}</svg></div>
            <div class="item-info-v9">
                <div style="display:flex; align-items:center; gap:8px;">
                    <div id="title-text-${item.job_id}" class="item-title-v9">${item.original_filename}</div>
                    <button class="title-edit-btn-v9" style="padding:2px;" onclick="event.stopPropagation(); window.startInlineRename('${item.job_id}', 'title-text-${item.job_id}', true)">
                        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M11 4H4a2 2 0 00-2 2v14a2 2 0 002 2h14a2 2 0 002-2v-7M18.5 2.5a2.121 2.121 0 013 3L12 15l-4 1 1-4 9.5-9.5z"/></svg>
                    </button>
                </div>
                <div style="font-size:0.85rem; color:rgba(255,255,255,0.4);">${item.date}</div>
            </div>
            <div><span class="st-badge-v9 ${badgeStyle}">${STATUS_MAP[item.status] || item.status}</span></div>
            <div style="color:rgba(255,255,255,0.4); text-align:right; font-size:0.9rem;">${dur}</div>
            <button class="item-del-btn-v9" onclick="event.stopPropagation(); window.deleteMeeting(event, '${item.job_id}')">
                <svg style="width:18px; height:18px;" viewBox="0 0 24 24" fill="none" stroke="currentColor"><path d="M3 6h18M19 6v14a2 2 0 01-2 2H7a2 2 0 01-2-2V6m3 0V4a2 2 0 012-2h4a2 2 0 012 2v2"/></svg>
            </button>
        </div>`;
    }

    window.handleRowClick = (e, jobId) => { showView('result-view'); window.loadMeeting(jobId); };

    window.startInlineRename = (jobId, elementId, isList = false) => {
        const el = getEl(elementId);
        const oldName = el.innerText;
        const input = document.createElement('input');
        input.type = 'text'; input.value = oldName;
        input.className = 'inline-edit-v9';
        input.style.width = isList ? '200px' : '100%';
        const save = async () => {
            const newName = input.value ? input.value.trim() : oldName;
            if (newName && newName !== oldName) {
                try {
                    const res = await fetch(`${API_BASE}/api/jobs/${jobId}/rename`, {
                        method: 'POST', headers: { 'Content-Type': 'application/json' },
                        body: JSON.stringify({ new_name: newName })
                    });
                    if (res.ok) { el.innerText = newName; if (currentJobId === jobId) getEl('m-title').innerText = newName; showToast("제목이 변경되었습니다."); fetchHistory(); }
                } catch(e) { el.innerText = oldName; }
            } else { el.innerText = oldName; }
        };
        input.onkeydown = (e) => { if (e.key === 'Enter') { e.preventDefault(); save(); } if (e.key === 'Escape') el.innerText = oldName; };
        input.onblur = save;
        el.innerHTML = ""; el.appendChild(input); input.focus();
    };

    window.loadMeeting = async (jobId) => {
        if (!jobId) return;
        currentJobId = jobId;
        try {
            const res = await fetch(`${API_BASE}/api/status/${jobId}`);
            const data = await res.json();
            updateDetailUI(data);
        } catch(e) { }
    };

    function updateDetailUI(data) {
        if (window.currentActiveView !== 'result-view' && window.currentActiveView !== 'processing-view') return;
        currentJobId = data.job_id;
        getEl('m-title').innerText = data.original_filename;
        getEl('audio-player').src = `${API_BASE}${data.audio_url}`;
        
        const bStyle = STATUS_STYLE_MAP[data.status] || "";
        getEl('ws-status-badge-container').innerHTML = `<span class="st-badge-v9 ${bStyle}">${STATUS_MAP[data.status] || data.status}</span>`;

        const tCont = getEl('transcript-container');
        const segments = data.segments_raw || [];
        
        if (data.status === "transcribing") {
            tCont.innerHTML = `<div style="padding:100px; text-align:center;"><div class="spinner-v9" style="margin:0 auto 20px;"></div><p style="font-weight:700; color:var(--accent-v9);">텍스트 변환 중... (${data.progress || 0}%)</p></div>`;
        } else if (segments.length > 0) {
            let html = ""; let currentGroup = null;
            segments.forEach(seg => {
                const spk = seg.speaker || "참석자 1";
                if (!currentGroup || currentGroup.speaker !== spk) {
                    if (currentGroup) html += `<div class="speaker-block-v9"><div class="speaker-header-v9"><span class="speaker-name-v9">${currentGroup.speaker}</span></div><div class="speaker-text-v9">${currentGroup.texts.join('\n')}</div></div>`;
                    currentGroup = { speaker: spk, texts: [seg.text] };
                } else currentGroup.texts.push(seg.text);
            });
            if (currentGroup) html += `<div class="speaker-block-v9"><div class="speaker-header-v9"><span class="speaker-name-v9">${currentGroup.speaker}</span></div><div class="speaker-text-v9">${currentGroup.texts.join('\n')}</div></div>`;
            tCont.innerHTML = html;
        } else {
            tCont.innerHTML = `<div style="padding:100px; text-align:center; opacity:0.4;">${STATUS_MAP[data.status] || '분석 중'}...</div>`;
        }

        const s = data.structured || {};
        const pSum = getEl('processing-card-ws');
        const sCont = getEl('summary-content');
        const fSum = getEl('fail-card-ws');

        if (["uploaded", "transcribing", "structuring"].includes(data.status)) {
            sCont.classList.add('hidden'); fSum.classList.add('hidden'); pSum.classList.remove('hidden');
            getEl('ws-proc-status').innerText = `${STATUS_MAP[data.status]}...`;
            getEl('ws-proc-bar').style.width = `${data.progress || 10}%`;
        } else if (data.status === "summary_failed" || data.status === "transcribed" || (data.status === "structured" && !s.topic)) {
            sCont.classList.add('hidden'); pSum.classList.add('hidden'); fSum.classList.remove('hidden');
            // [FIX] Show actual failure reason from meta
            getEl('sum-fail-reason').innerText = data.failure_reason || "모델 응답 지연";
            getEl('btn-retry-sum').innerText = (data.status === "transcribed") ? "요약 생성하기" : "요약 재시도";
        } else {
            pSum.classList.add('hidden'); fSum.classList.add('hidden'); sCont.classList.remove('hidden');
            getEl('sum-desc').innerText = s.one_line_description || "회의 리포트";
            getEl('sum-topic').innerText = s.topic || "회의 주제";
            getEl('sum-body').innerHTML = (Array.isArray(s.summary) ? s.summary : []).map(line => `<li>${line}</li>`).join('') || '';
            getEl('m-keywords').innerHTML = (s.keywords || []).map(k => `<span class="st-badge-v9 st-v9-processing" style="margin-right:8px; display:inline-block;">${k}</span>`).join('');
        }
    }

    function startPolling(jobId) {
        if (pollInterval) clearInterval(pollInterval);
        pollInterval = setInterval(async () => {
            try {
                const res = await fetch(`${API_BASE}/api/status/${jobId}`);
                const data = await res.json();
                if (currentJobId === jobId) updateDetailUI(data);
                if (data.status === 'structured' || data.status === 'summary_failed') { clearInterval(pollInterval); fetchHistory(); }
            } catch(e) { }
        }, 3000);
    }

    document.addEventListener('DOMContentLoaded', () => {
        const bind = (id, fn) => { const el = getEl(id); if (el) el.onclick = fn; };
        bind('nav-home', () => showView('home-view'));
        bind('nav-list', () => { showView('archive-view'); fetchHistory(); });
        bind('nav-start-rec-side', startRecording);
        bind('hero-start-rec', startRecording);
        bind('back-to-prev', () => { showView('archive-view'); fetchHistory(); });
        bind('btn-view-now', () => { showView('archive-view'); fetchHistory(); });
        
        bind('btn-retry-sum', async () => {
            if (!currentJobId) return;
            showToast("요약을 생성합니다.");
            const pSum = getEl('processing-card-ws'); const fSum = getEl('fail-card-ws'); const sCont = getEl('summary-content');
            if (pSum && fSum && sCont) { fSum.classList.add('hidden'); sCont.classList.add('hidden'); pSum.classList.remove('hidden'); getEl('ws-proc-status').innerText = "요약 요청 중..."; getEl('ws-proc-bar').style.width = "80%"; }
            await fetch(`${API_BASE}/api/jobs/${currentJobId}/retry-summary`, { method: 'POST' });
            startPolling(currentJobId);
        });

        bind('btn-retry-stt', async () => {
            if (!currentJobId || !confirm("재변환하시겠습니까?")) return;
            showToast("재변환 시작");
            await fetch(`${API_BASE}/api/jobs/${currentJobId}/retry-stt`, { method: 'POST' });
            startPolling(currentJobId);
        });

        bind('btn-edit-title', () => window.startInlineRename(currentJobId, 'm-title'));
        bind('btn-down-audio', () => { window.location.href = `${API_BASE}/api/jobs/${currentJobId}/audio`; });
        
        bind('btn-edit-trans', () => toggleEdit('transcript-container', 'btn-edit-trans', 'btn-save-trans'));
        bind('btn-save-trans', () => { toggleEdit('transcript-container', 'btn-edit-trans', 'btn-save-trans'); showToast("저장되었습니다."); });
        bind('btn-copy-trans', () => { navigator.clipboard.writeText(getEl('transcript-container').innerText).then(() => showToast("복사되었습니다.")); });
        bind('btn-edit-sum', () => toggleEdit('summary-content', 'btn-edit-sum', 'btn-save-sum'));
        bind('btn-save-sum', () => { toggleEdit('summary-content', 'btn-edit-sum', 'btn-save-sum'); showToast("저장되었습니다."); });

        getEl('file-input-hero').onchange = (e) => { if(e.target.files[0]) uploadFile(e.target.files[0]); };
        getEl('file-input-side').onchange = (e) => { if(e.target.files[0]) uploadFile(e.target.files[0]); };
        bind('stop-btn', () => { if (mediaRecorder) { mediaRecorder.stop(); mediaRecorder.stream.getTracks().forEach(t => t.stop()); } clearInterval(timerInterval); });
        
        fetchHistory(); showView('home-view');
        
        // [CHECK] Check Desktop Connection
        fetch(`${API_BASE}/api/recent`).then(() => console.log("Connected to Desktop")).catch(() => alert("데스크탑 서버(192.168.0.43)가 꺼져 있습니다."));
    });

    async function uploadFile(file) {
        showView('processing-view');
        const formData = new FormData(); formData.append('file', file);
        try {
            const res = await fetch(`${API_BASE}/api/upload`, { method: 'POST', body: formData });
            const data = await res.json();
            if (data.success) { currentJobId = data.job_id; startPolling(data.job_id); }
        } catch(e) { showView('home-view'); alert("파일 업로드 실패 (네트워크 확인)"); }
    }

    function toggleEdit(containerId, editBtnId, saveBtnId) {
        const container = getEl(containerId); const editBtn = getEl(editBtnId); const saveBtn = getEl(saveBtnId);
        const isEditing = container.contentEditable === 'true';
        if (!isEditing) { container.contentEditable = 'true'; container.style.background = 'rgba(255,255,255,0.05)'; container.focus(); editBtn.innerText = '취소'; saveBtn.classList.remove('hidden'); }
        else { container.contentEditable = 'false'; container.style.background = 'none'; editBtn.innerText = '편집'; saveBtn.classList.add('hidden'); }
    }

    function startRecording() {
        if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
            alert("이 브라우저는 녹음을 지원하지 않거나 보안 연결(HTTPS)이 필요합니다. chrome://flags 설정을 확인해 주세요.");
            return;
        }
        navigator.mediaDevices.getUserMedia({ audio: true }).then(stream => {
            showView('recording-view');
            mediaRecorder = new MediaRecorder(stream); audioChunks = [];
            mediaRecorder.ondataavailable = (e) => audioChunks.push(e.data);
            mediaRecorder.onstop = () => { 
                const blob = new Blob(audioChunks, { type: 'audio/webm' }); 
                uploadFile(new File([blob], `rec_${Date.now()}.webm`)); 
            };
            mediaRecorder.start(); startTime = Date.now();
            timerInterval = setInterval(() => { 
                const d = Date.now() - startTime;
                const m = Math.floor(d / 60000).toString().padStart(2, '0');
                const s = Math.floor((d % 60000) / 1000).toString().padStart(2, '0');
                getEl('recording-timer').innerText = `00:00:${s}`; 
            }, 1000);
        }).catch(err => {
            console.error("Mic error:", err);
            alert("마이크 권한을 허용해 주시거나, 브라우저 보안 설정을 확인해 주세요.");
        });
    }

    function showToast(message) {
        const container = getEl('toast-container-v9');
        const toast = document.createElement('div'); toast.className = 'toast-v9';
        toast.innerText = message; container.appendChild(toast);
        setTimeout(() => toast.remove(), 3000);
    }
})();
