// TALKDOC Professional Workspace Edition - stabilized app logic
(function () {
    const getEl = (id) => document.getElementById(id);
    const API_BASE = `${window.location.protocol}//${window.location.hostname}:8000`;

    const STATUS_MAP = {
        uploaded: "업로드 완료",
        preprocessing: "전처리 중",
        loading_model: "모델 준비 중",
        transcribing: "음성 변환 중",
        aligning: "정렬 중",
        diarizing: "화자 분리 중",
        transcribed: "전사 완료",
        structuring: "회의록 생성 중",
        structured: "분석 완료",
        failed_transcription: "전사 실패",
        summary_failed: "요약 실패",
    };

    const STATUS_STYLE_MAP = {
        structured: "st-v9-complete",
        transcribed: "st-v9-complete",
        transcribing: "st-v9-processing",
        structuring: "st-v9-processing",
        preprocessing: "st-v9-processing",
        aligning: "st-v9-processing",
        diarizing: "st-v9-processing",
        loading_model: "st-v9-processing",
        uploaded: "st-v9-processing",
        failed_transcription: "st-v9-failed",
        summary_failed: "st-v9-failed",
    };

    const sourceIconSvg = {
        record: `<svg class="icon-v9-white" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5"><path d="M12 3a3 3 0 0 0-3 3v6a3 3 0 0 0 6 0V6a3 3 0 0 0-3-3z"></path><path d="M19 11v1a7 7 0 0 1-14 0v-1"></path><path d="M12 19v2"></path></svg>`,
        upload: `<svg class="icon-v9-white" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5"><path d="M12 16V4"></path><path d="M7 9l5-5 5 5"></path><path d="M5 20h14"></path></svg>`,
    };

    const speakerColors = ["#5B5CFF", "#18C3E8", "#16C784", "#F59E0B", "#EF4444", "#A855F7", "#EC4899", "#84CC16", "#14B8A6", "#F97316"];
    const defaultSpeakerIds = ["SPEAKER_00", "SPEAKER_01", "SPEAKER_02"];

    let currentJobId = null;
    let currentListView = "home-view";
    let pollInterval = null;
    let speakerMap = {};
    let autoSpeakerColorMap = {};
    let isTranscriptEditing = false;
    let activeSpeakerRenameId = null;
    let pendingSpeakerColorPickerId = null;
    let activeWorkspaceTab = "transcript";

    let mediaRecorder = null;
    let recordingStream = null;
    let recordingChunks = [];
    let recordingStartedAt = null;
    let recordingTimerInterval = null;
    let recordingAudioContext = null;
    let recordingAnalyser = null;
    let recordingDataArray = null;
    let recordingWaveFrame = null;

    function escapeHtml(value) {
        return String(value ?? "")
            .replace(/&/g, "&amp;")
            .replace(/</g, "&lt;")
            .replace(/>/g, "&gt;")
            .replace(/"/g, "&quot;")
            .replace(/'/g, "&#39;");
    }

    function formatDuration(seconds) {
        if (!Number.isFinite(seconds) || seconds <= 0) return "00:00";
        const total = Math.round(seconds);
        const hours = Math.floor(total / 3600);
        const minutes = Math.floor((total % 3600) / 60);
        const secs = total % 60;
        const parts = hours > 0 ? [hours, minutes, secs] : [minutes, secs];
        return parts.map((value) => String(value).padStart(2, "0")).join(":");
    }

    function defaultSpeakerColor(rawId) {
        const normalizedId = String(rawId || "").trim();
        if (!normalizedId || /unknown/i.test(normalizedId)) return "#94A3B8";
        if (autoSpeakerColorMap[normalizedId]) return autoSpeakerColorMap[normalizedId];

        let hash = 0;
        for (let i = 0; i < normalizedId.length; i += 1) {
            hash = ((hash << 5) - hash + normalizedId.charCodeAt(i)) | 0;
        }
        const startIdx = Math.abs(hash) % speakerColors.length;
        const usedColors = new Set(
            Object.entries(speakerMap)
                .filter(([id]) => id !== normalizedId)
                .map(([, entry]) => (entry && typeof entry === "object" ? String(entry.color || "").trim() : ""))
                .filter(Boolean)
        );

        for (let offset = 0; offset < speakerColors.length; offset += 1) {
            const candidate = speakerColors[(startIdx + offset) % speakerColors.length];
            if (!usedColors.has(candidate)) {
                autoSpeakerColorMap[normalizedId] = candidate;
                return candidate;
            }
        }

        const fallback = speakerColors[startIdx];
        autoSpeakerColorMap[normalizedId] = fallback;
        return fallback;
    }

    function normalizeSpeakerEntry(rawId, entry) {
        if (entry && typeof entry === "object" && !Array.isArray(entry)) {
            const nextColor = String(entry.color || "").trim() || defaultSpeakerColor(rawId);
            autoSpeakerColorMap[String(rawId || "").trim()] = nextColor;
            return {
                name: String(entry.name || rawId || "").trim() || String(rawId || "").trim() || "Unknown",
                color: nextColor,
            };
        }
        if (typeof entry === "string") {
            const nextColor = defaultSpeakerColor(rawId);
            autoSpeakerColorMap[String(rawId || "").trim()] = nextColor;
            return {
                name: entry.trim() || String(rawId || "").trim() || "Unknown",
                color: nextColor,
            };
        }
        const nextColor = defaultSpeakerColor(rawId);
        autoSpeakerColorMap[String(rawId || "").trim()] = nextColor;
        return {
            name: String(rawId || "").trim() || "Unknown",
            color: nextColor,
        };
    }

    function getSpeakerConfig(rawId) {
        return normalizeSpeakerEntry(rawId, speakerMap[rawId]);
    }

    function getSpeakerColor(rawId) {
        return getSpeakerConfig(rawId).color;
    }

    function getDisplaySpeakerName(rawId) {
        return getSpeakerConfig(rawId).name || rawId;
    }

    function splitSpeakerLabel(rawId) {
        const displayName = getDisplaySpeakerName(rawId);
        if (displayName === rawId) {
            return { primary: rawId, secondary: "" };
        }
        return { primary: displayName, secondary: rawId };
    }

    function getSpeakerIds(segments) {
        const ids = new Set(defaultSpeakerIds);
        Object.keys(speakerMap).forEach((id) => ids.add(id));
        (segments || []).forEach((seg) => ids.add(seg.speaker || "SPEAKER_00"));
        return [...ids].filter(Boolean).sort();
    }

    function getSpeakerColorInput(rawId) {
        return Array.from(document.querySelectorAll("[data-speaker-color-input]")).find((el) => el.dataset.speakerColorInput === rawId) || null;
    }

    function renderStatusBadge(status) {
        const label = STATUS_MAP[status] || status || "대기 중";
        const className = STATUS_STYLE_MAP[status] || "";
        return `<span class="st-badge-v9 ${className}">${escapeHtml(label)}</span>`;
    }

    function renderMeetingCard(item, compact = false) {
        const source = item.source === "record" ? "record" : "upload";
        const title = item.original_filename || item.title || item.job_id;
        const subtitle = item.created_at || item.date || "-";
        const sourceLabel = source === "record" ? "직접 녹음" : "파일 업로드";

        return `
            <article class="meeting-card-v9 ${compact ? "meeting-card-compact-v9" : ""}" data-job-id="${escapeHtml(item.job_id)}">
                <div class="meeting-card-icon-v9 ${source === "record" ? "bg-rec-v9" : "bg-upload-v9"}">
                    ${sourceIconSvg[source]}
                </div>
                <div class="meeting-card-main-v9">
                    <div class="meeting-card-info-row-v9">
                        <div class="meeting-card-title-group-v9">
                            <h4 class="meeting-card-title-v9">${escapeHtml(title)}</h4>
                            <button type="button" class="meeting-card-action-btn-v9" data-card-rename="${escapeHtml(item.job_id)}" aria-label="제목 편집">
                                <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M12 20h9"/><path d="M16.5 3.5a2.121 2.121 0 1 1 3 3L7 19l-4 1 1-4 12.5-12.5z"/></svg>
                            </button>
                        </div>
                        <div class="meeting-card-trailing-v9">
                            <div class="meeting-card-status-v9 meeting-card-status-inline-v9">${renderStatusBadge(item.status)}</div>
                            <div class="meeting-card-meta-v9">
                                <span>${escapeHtml(sourceLabel)}</span>
                                <span>${escapeHtml(subtitle)}</span>
                                <span>${escapeHtml(formatDuration(Number(item.duration_seconds || 0)))}</span>
                            </div>
                            <button type="button" class="meeting-card-action-btn-v9 danger" data-card-delete="${escapeHtml(item.job_id)}" aria-label="카드 삭제">
                                <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M3 6h18"/><path d="M8 6V4h8v2"/><path d="M19 6l-1 14H6L5 6"/></svg>
                            </button>
                        </div>
                    </div>
                </div>
            </article>
        `;
    }

    function renderMeetingLists(items) {
        const archiveList = getEl("archive-full-list");
        const homeList = getEl("home-recent-list");
        const countEl = getEl("meeting-count-total");

        if (archiveList) {
            archiveList.innerHTML = items.map((item) => renderMeetingCard(item)).join("");
        }
        if (homeList) {
            homeList.innerHTML = items.slice(0, 4).map((item) => renderMeetingCard(item)).join("");
        }
        if (countEl) {
            countEl.innerText = `${items.length}건`;
        }
    }

    function renderSummaryList(targetId, items) {
        const el = getEl(targetId);
        if (!el) return;
        el.innerHTML = (items || []).map((item) => `<li>${escapeHtml(item)}</li>`).join("");
    }

    function listify(value) {
        if (Array.isArray(value)) {
            return value.map((item) => String(item || "").trim()).filter(Boolean);
        }
        if (typeof value === "string" && value.trim()) {
            return [value.trim()];
        }
        return [];
    }

    function stripSpeakerLabel(value) {
        return String(value || "")
            .replace(/^\[(speaker[_\s-]*\d+|unknown|화자\s*\d+)\]\s*/i, "")
            .replace(/^(speaker[_\s-]*\d+|unknown)\s*[:\-]\s*/i, "")
            .replace(/\bSPEAKER[_\s-]*\d+\b/gi, "")
            .replace(/\s{2,}/g, " ")
            .trim()
            .replace(/^[-:\s]+|[-:\s]+$/g, "");
    }

    function normalizeKeyword(value) {
        const clean = String(value || "")
            .trim()
            .replace(/^#+\s*/, "")
            .replace(/^#+/, "")
            .trim();
        return clean && clean !== "내용 없음" ? `#${clean}` : "";
    }

    function normalizeRiskText(value) {
        const text = stripSpeakerLabel(value).trim();
        if (!text) return "";
        if (/^(내용\s*없음|식별된\s*리스크\s*없음|식별된\s*위험\s*요소나\s*추가\s*확인\s*사항|검토\s*필요)\s*(검토\s*필요)?$/.test(text)) {
            return "";
        }
        if (/^(내용\s*없음|식별된\s*리스크\s*없음|식별된\s*위험\s*요소나\s*추가\s*확인\s*사항).*검토\s*필요$/.test(text)) {
            return "";
        }
        return text;
    }

    function normalizeSummaryData(structured) {
        const purpose = stripSpeakerLabel(
            structured?.purpose || structured?.meeting_purpose || structured?.objective || structured?.topic || ""
        );
        const actionItems = listify(structured?.action_items || structured?.tasks).map((item) =>
            stripSpeakerLabel(item)
                .replace(/^\[[^\]]+\]\s*/, "")
                .replace(/^(인터뷰를 통한|인터뷰를 통해|설문조사를 통해 얻은|설문조사를 통한)\s*/, "")
                .replace(/\s*을 통해 얻은\s*/g, " ")
                .replace(/\s*를 통해 얻은\s*/g, " ")
                .replace(/\s*을 통한\s*/g, " ")
                .replace(/\s*를 통한\s*/g, " ")
                .trim()
        ).filter(Boolean);
        const risks = listify(structured?.risks || structured?.open_issues || structured?.issues)
            .map(normalizeRiskText)
            .filter(Boolean);

        return {
            purpose,
            brief_summary: listify(structured?.brief_summary || structured?.summary || structured?.main_points).map(stripSpeakerLabel),
            discussion_points: listify(structured?.discussion_points || structured?.main_points).map(stripSpeakerLabel),
            decisions: listify(structured?.decisions).map(stripSpeakerLabel),
            action_items: actionItems,
            risks: risks.length ? risks : ["내용 없음"],
            keywords: listify(structured?.keywords).map(normalizeKeyword).filter(Boolean).slice(0, 6),
        };
    }

    function getStructuredSummarySource(data) {
        if (data?.structured && typeof data.structured === "object" && Object.keys(data.structured).length) {
            return data.structured;
        }
        return {
            purpose: data?.purpose,
            brief_summary: data?.brief_summary,
            discussion_points: data?.discussion_points,
            decisions: data?.decisions,
            action_items: data?.action_items,
            risks: data?.risks,
            keywords: data?.keywords,
            summary: data?.summary,
            main_points: data?.main_points,
            topic: data?.topic,
        };
    }

    function setWorkspaceTab(tabName) {
        activeWorkspaceTab = tabName === "summary" ? "summary" : "transcript";
        const detailGrid = document.querySelector(".detail-grid-v9");
        if (detailGrid) {
            detailGrid.classList.toggle("mobile-show-transcript", activeWorkspaceTab === "transcript");
            detailGrid.classList.toggle("mobile-show-summary", activeWorkspaceTab === "summary");
        }
        document.querySelectorAll("[data-workspace-tab]").forEach((button) => {
            button.classList.toggle("active", button.dataset.workspaceTab === activeWorkspaceTab);
        });
        document.querySelectorAll("[data-pane]").forEach((pane) => {
            const isActive = pane.dataset.pane === activeWorkspaceTab;
            pane.classList.toggle("workspace-pane-hidden-v9", !isActive);
            pane.classList.toggle("workspace-pane-active-v9", isActive);
        });
    }

    function syncSpeakerMapToJobData(targetData) {
        if (!targetData) return;
        const normalizedMap = {};
        Object.keys(speakerMap).forEach((rawId) => {
            normalizedMap[rawId] = normalizeSpeakerEntry(rawId, speakerMap[rawId]);
        });
        speakerMap = normalizedMap;
        targetData.speaker_names = { ...normalizedMap };
    }

    function ensureRecordingVisualizer() {
        const wrapper = document.querySelector("#recording-view .rec-wrap-v9");
        if (!wrapper) return null;

        let visualizer = getEl("visualizer");
        if (!visualizer) {
            const visualWrap = document.createElement("div");
            visualWrap.className = "vis-v9";
            visualWrap.innerHTML = `
                <div class="recording-wave-shell-v9">
                    <div class="recording-indicator-v9">녹음 중</div>
                    <canvas id="visualizer" width="800" height="150"></canvas>
                </div>
            `;
            wrapper.insertBefore(visualWrap, getEl("stop-btn"));
            visualizer = getEl("visualizer");
        }

        return visualizer;
    }

    function stopWaveform() {
        if (recordingWaveFrame) {
            cancelAnimationFrame(recordingWaveFrame);
            recordingWaveFrame = null;
        }
        if (recordingAudioContext) {
            recordingAudioContext.close().catch(() => {});
            recordingAudioContext = null;
        }
        recordingAnalyser = null;
        recordingDataArray = null;
    }

    function startWaveform(stream) {
        const canvas = ensureRecordingVisualizer();
        if (!canvas) return;

        stopWaveform();

        const AudioCtx = window.AudioContext || window.webkitAudioContext;
        if (!AudioCtx) return;

        const ctx = canvas.getContext("2d");
        if (!ctx) return;

        recordingAudioContext = new AudioCtx();
        const source = recordingAudioContext.createMediaStreamSource(stream);
        recordingAnalyser = recordingAudioContext.createAnalyser();
        recordingAnalyser.fftSize = 2048;
        recordingDataArray = new Uint8Array(recordingAnalyser.fftSize);
        source.connect(recordingAnalyser);

        const draw = () => {
            if (!recordingAnalyser || !recordingDataArray) return;

            recordingAnalyser.getByteTimeDomainData(recordingDataArray);
            ctx.clearRect(0, 0, canvas.width, canvas.height);
            ctx.fillStyle = "rgba(255, 255, 255, 0.03)";
            ctx.fillRect(0, 0, canvas.width, canvas.height);
            ctx.lineWidth = 3;
            ctx.strokeStyle = "#0a84ff";
            ctx.beginPath();

            const sliceWidth = canvas.width / recordingDataArray.length;
            let x = 0;
            for (let i = 0; i < recordingDataArray.length; i += 1) {
                const v = recordingDataArray[i] / 128.0;
                const y = (v * canvas.height) / 2;
                if (i === 0) ctx.moveTo(x, y);
                else ctx.lineTo(x, y);
                x += sliceWidth;
            }

            ctx.lineTo(canvas.width, canvas.height / 2);
            ctx.stroke();
            recordingWaveFrame = requestAnimationFrame(draw);
        };

        draw();
    }

    function buildSummaryMarkdown(data) {
        const title = data?.original_filename || "회의록";
        const structured = normalizeSummaryData(getStructuredSummarySource(data));
        const sections = [
            ["회의 목적", structured.purpose ? [structured.purpose] : []],
            ["핵심 요약", structured.brief_summary || []],
            ["핵심 논의 포인트", structured.discussion_points || []],
            ["의사결정 사항", structured.decisions || []],
            ["실행 액션 아이템", structured.action_items || []],
            ["리스크 또는 미해결 이슈", structured.risks || []],
            ["핵심 키워드", (structured.keywords || []).map(normalizeKeyword).filter(Boolean)],
        ];

        let markdown = "# 회의록\n\n";
        markdown += `- 제목: ${title}\n`;
        if (data?.created_at || data?.date) markdown += `- 생성 일시: ${data.created_at || data.date}\n`;
        if (data?.duration_seconds) markdown += `- 녹음 길이: ${formatDuration(Number(data.duration_seconds))}\n`;
        markdown += "\n";

        sections.forEach(([heading, values]) => {
            markdown += `## ${heading}\n`;
            if (!values.length) {
                markdown += "- 내용 없음\n\n";
                return;
            }
            markdown += values.map((value) => `- ${value}`).join("\n");
            markdown += "\n\n";
        });

        return markdown.trim();
    }

    function setTranscriptEditing(enabled) {
        isTranscriptEditing = enabled;
        const container = getEl("transcript-container");
        const editButton = getEl("btn-edit-trans");
        const saveButton = getEl("btn-save-trans");

        if (container) {
            container.classList.toggle("transcript-editing-v9", enabled);
            container.querySelectorAll(".speaker-text-v9").forEach((el) => {
                el.contentEditable = enabled ? "true" : "false";
            });
        }
        if (editButton) editButton.innerText = enabled ? "취소" : "편집";
        if (saveButton) saveButton.classList.toggle("hidden", !enabled);
        if (window.lastJobData?.segments_raw) {
            renderTranscript(window.lastJobData.segments_raw, window.lastJobData.status);
        }
    }

    function syncTranscriptTextFromDom() {
        if (!window.lastJobData?.segments_raw) return;
        document.querySelectorAll(".speaker-text-v9").forEach((el) => {
            const idx = Number(el.dataset.segIdx);
            if (Number.isInteger(idx) && window.lastJobData.segments_raw[idx]) {
                window.lastJobData.segments_raw[idx].text = el.innerText.trim();
            }
        });
    }

    async function saveTranscriptToServer() {
        if (!currentJobId || !window.lastJobData?.segments_raw) return;
        syncTranscriptTextFromDom();

        const payload = {
            segments: window.lastJobData.segments_raw,
            speaker_names: speakerMap,
        };

        try {
            await fetch(`${API_BASE}/api/jobs/${currentJobId}/transcript`, {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify(payload),
            });
            showToast("변경 내용을 저장했습니다.");
        } catch (error) {
            console.error("Transcript save failed", error);
            showToast("저장에 실패했습니다.");
        }
    }

    async function fetchHistory() {
        try {
            const res = await fetch(`${API_BASE}/api/recent`);
            const items = await res.json();
            renderMeetingLists(items);
        } catch (error) {
            console.error("Recent fetch failed", error);
            showToast("회의 목록을 불러오지 못했습니다.");
        }
    }

    function renderSpeakerBar(segments) {
        const speakerMgmt = getEl("speaker-mgmt-bar");
        if (!speakerMgmt) return;

        speakerMgmt.innerHTML = getSpeakerIds(segments).map((rawId) => {
            const label = splitSpeakerLabel(rawId);
            if (activeSpeakerRenameId === rawId) {
                return `
                    <div class="speaker-chip-v9 is-editing" data-speaker-chip="${escapeHtml(rawId)}">
                        <span class="speaker-chip-dot-v9" style="background:${getSpeakerColor(rawId)};"></span>
                        <input type="text" class="speaker-chip-input-v9" data-speaker-input="${escapeHtml(rawId)}" value="${escapeHtml(getDisplaySpeakerName(rawId))}" maxlength="30" />
                        <input type="color" class="speaker-chip-color-input-v9" data-speaker-color-input="${escapeHtml(rawId)}" value="${escapeHtml(getSpeakerColor(rawId))}" aria-label="${escapeHtml(rawId)} color" />
                        <span class="speaker-chip-id-v9">${escapeHtml(rawId)}</span>
                    </div>
                `;
            }

            return `
                <button type="button" class="speaker-chip-v9" data-speaker-chip="${escapeHtml(rawId)}">
                    <span class="speaker-chip-dot-v9" data-speaker-color-trigger="${escapeHtml(rawId)}" title="색상 변경" style="background:${getSpeakerColor(rawId)};"></span>
                    <span class="speaker-chip-name-v9">${escapeHtml(label.primary)}</span>
                    ${label.secondary ? `<span class="speaker-chip-id-v9">${escapeHtml(label.secondary)}</span>` : ""}
                </button>
            `;
        }).join("");

        const colorPickerId = pendingSpeakerColorPickerId;
        pendingSpeakerColorPickerId = null;
        if (colorPickerId) {
            const colorInput = getSpeakerColorInput(colorPickerId);
            if (colorInput) {
                window.requestAnimationFrame(() => {
                    if (typeof colorInput.showPicker === "function") colorInput.showPicker();
                    else colorInput.click();
                });
            }
            return;
        }

        const activeInput = speakerMgmt.querySelector("[data-speaker-input]");
        if (activeInput) {
            activeInput.focus();
            activeInput.select();
        }
    }

    function renderTranscript(segments, status) {
        const transcriptContainer = getEl("transcript-container");
        if (!transcriptContainer) return;

        if (["uploaded", "preprocessing", "loading_model", "transcribing", "aligning", "diarizing"].includes(status)) {
            transcriptContainer.innerHTML = `<div class="transcript-empty-v9"><div class="spinner-v9" style="margin:0 auto 20px;"></div><p>음성 기록을 생성하고 있습니다.</p></div>`;
            return;
        }

        if (!segments.length) {
            transcriptContainer.innerHTML = `<div class="transcript-empty-v9"><p>표시할 음성 기록이 없습니다.</p></div>`;
            return;
        }

        const speakerOptions = getSpeakerIds(segments);
        transcriptContainer.innerHTML = segments.map((seg, idx) => {
            const rawSpk = seg.speaker || "SPEAKER_00";
            const label = splitSpeakerLabel(rawSpk);
            const optionsHtml = speakerOptions.map((speakerId) => `
                <option value="${escapeHtml(speakerId)}" ${speakerId === rawSpk ? "selected" : ""}>${escapeHtml(speakerId)}</option>
            `).join("");
            const speakerControlHtml = isTranscriptEditing
                ? `<select class="speaker-select-v9" data-seg-idx="${idx}" style="border-color:${getSpeakerColor(rawSpk)}; color:${getSpeakerColor(rawSpk)};">
                        ${optionsHtml}
                   </select>`
                : "";

            return `
                <article class="transcript-item-v9">
                    <div class="transcript-head-v9">
                        <div class="speaker-label-v9" style="color:${getSpeakerColor(rawSpk)};">
                            <strong>${escapeHtml(label.primary)}</strong>
                            ${label.secondary ? `<small>${escapeHtml(label.secondary)}</small>` : ""}
                        </div>
                        <div class="speaker-controls-v9">
                            <span class="speaker-time-v9">${escapeHtml(formatDuration(Number(seg.start || 0)))} - ${escapeHtml(formatDuration(Number(seg.end || 0)))}</span>
                            ${speakerControlHtml}
                        </div>
                    </div>
                    <div class="speaker-text-v9" data-seg-idx="${idx}" contenteditable="${isTranscriptEditing ? "true" : "false"}">${escapeHtml(seg.text || "")}</div>
                </article>
            `;
        }).join("");
    }

    function renderSummary(data) {
        const summaryContent = getEl("summary-content");
        const processingCard = getEl("processing-card-ws");
        const failCard = getEl("fail-card-ws");
        const structured = normalizeSummaryData(getStructuredSummarySource(data));

        if (!summaryContent || !processingCard || !failCard) return;

        if (["uploaded", "preprocessing", "loading_model", "transcribing", "aligning", "diarizing", "structuring"].includes(data.status)) {
            summaryContent.classList.add("hidden");
            failCard.classList.add("hidden");
            processingCard.classList.remove("hidden");
            return;
        }

        if (data.status === "summary_failed") {
            summaryContent.classList.add("hidden");
            processingCard.classList.add("hidden");
            failCard.classList.remove("hidden");
            return;
        }

        processingCard.classList.add("hidden");
        failCard.classList.add("hidden");
        summaryContent.classList.remove("hidden");

        getEl("sum-purpose").innerText = structured.purpose || "회의 목적이 아직 정리되지 않았습니다.";
        renderSummaryList("sum-brief", structured.brief_summary || []);
        renderSummaryList("sum-disc", structured.discussion_points || []);
        renderSummaryList("sum-decisions", structured.decisions || []);
        renderSummaryList("sum-actions", structured.action_items || []);
        renderSummaryList("sum-risks", structured.risks || []);
        getEl("m-keywords").innerHTML = (structured.keywords || []).map((keyword) => `<span class="keyword-chip-v9">${escapeHtml(normalizeKeyword(keyword))}</span>`).join("");
    }

    function updateDetailUI(data) {
        if (!data) return;

        const isSameJob = currentJobId === data.job_id;
        const incomingSpeakerMap = {};
        Object.entries(data.speaker_names || {}).forEach(([rawId, entry]) => {
            incomingSpeakerMap[rawId] = normalizeSpeakerEntry(rawId, entry);
        });
        if (!isSameJob) {
            autoSpeakerColorMap = {};
        }
        speakerMap = isSameJob ? { ...speakerMap, ...incomingSpeakerMap } : incomingSpeakerMap;
        currentJobId = data.job_id;
        syncSpeakerMapToJobData(data);
        window.lastJobData = data;

        const title = data.original_filename || "회의 기록";
        const titleEl = getEl("m-title");
        if (titleEl) titleEl.innerText = title;

        const audioPlayer = getEl("audio-player");
        if (audioPlayer) {
            const nextSrc = `${API_BASE}/api/jobs/${currentJobId}/audio`;
            if (audioPlayer.src !== nextSrc) audioPlayer.src = nextSrc;
        }

        const badgeContainer = getEl("ws-status-badge-container");
        if (badgeContainer) badgeContainer.innerHTML = renderStatusBadge(data.status);

        const progressBar = getEl("ws-proc-bar");
        if (progressBar) progressBar.style.width = `${Math.max(0, Math.min(100, Number(data.progress || 0)))}%`;

        const progressText = getEl("ws-proc-status");
        if (progressText) progressText.innerText = STATUS_MAP[data.status] || data.status || "분석 중";

        const segments = data.segments_raw || [];
        renderSpeakerBar(segments);
        renderTranscript(segments, data.status);
        renderSummary(data);
        setTranscriptEditing(isTranscriptEditing);
        setWorkspaceTab(activeWorkspaceTab);
    }

    function showView(id) {
        document.querySelectorAll(".view-v9").forEach((view) => view.classList.add("hidden"));
        getEl(id)?.classList.remove("hidden");
        if (id === "home-view" || id === "archive-view") currentListView = id;
        if (id === "result-view") setWorkspaceTab(activeWorkspaceTab);
    }

    async function handleFileUpload(file) {
        if (!file) return;

        const formData = new FormData();
        formData.append("file", file);
        showToast("파일 업로드 후 분석을 시작합니다.");

        try {
            const res = await fetch(`${API_BASE}/api/upload`, { method: "POST", body: formData });
            const data = await res.json();
            if (!data.success) {
                showToast("업로드에 실패했습니다.");
                return;
            }
            showView("result-view");
            await startPolling(data.job_id);
        } catch (error) {
            console.error("Upload failed", error);
            showToast("업로드에 실패했습니다.");
        }
    }

    async function beginRecording() {
        if (!navigator.mediaDevices?.getUserMedia) {
            showToast("현재 브라우저는 녹음을 지원하지 않습니다.");
            return;
        }
        if (mediaRecorder && mediaRecorder.state === "recording") return;

        try {
            recordingStream = await navigator.mediaDevices.getUserMedia({ audio: true });
        } catch (error) {
            console.error("Microphone denied", error);
            showToast("마이크 권한을 확인해 주세요.");
            return;
        }

        const mimeType = MediaRecorder.isTypeSupported("audio/webm;codecs=opus") ? "audio/webm;codecs=opus" : "audio/webm";
        recordingChunks = [];
        mediaRecorder = new MediaRecorder(recordingStream, { mimeType });

        mediaRecorder.ondataavailable = (event) => {
            if (event.data?.size) recordingChunks.push(event.data);
        };
        mediaRecorder.onstop = async () => {
            const blob = new Blob(recordingChunks, { type: mediaRecorder.mimeType || "audio/webm" });
            const file = new File([blob], `rec_${Date.now()}.webm`, { type: blob.type });
            cleanupRecordingUi();
            await handleFileUpload(file);
        };

        mediaRecorder.start();
        startWaveform(recordingStream);
        recordingStartedAt = Date.now();
        showView("recording-view");
        updateRecordingTimer();
        recordingTimerInterval = window.setInterval(updateRecordingTimer, 1000);
        showToast("녹음을 시작했습니다.");
    }

    function updateRecordingTimer() {
        const timerEl = getEl("recording-timer");
        if (!timerEl || !recordingStartedAt) return;
        const elapsed = Math.floor((Date.now() - recordingStartedAt) / 1000);
        const hours = Math.floor(elapsed / 3600);
        const minutes = Math.floor((elapsed % 3600) / 60);
        const seconds = elapsed % 60;
        timerEl.innerText = [hours, minutes, seconds].map((value) => String(value).padStart(2, "0")).join(":");
    }

    function cleanupRecordingUi() {
        if (recordingTimerInterval) {
            clearInterval(recordingTimerInterval);
            recordingTimerInterval = null;
        }
        stopWaveform();
        if (recordingStream) {
            recordingStream.getTracks().forEach((track) => track.stop());
            recordingStream = null;
        }
        recordingStartedAt = null;
        mediaRecorder = null;
        recordingChunks = [];

        const timerEl = getEl("recording-timer");
        if (timerEl) timerEl.innerText = "00:00:00";
    }

    function stopRecording() {
        if (mediaRecorder && mediaRecorder.state === "recording") {
            mediaRecorder.stop();
            showToast("녹음을 종료하고 업로드합니다.");
        }
    }

    async function startPolling(jobId) {
        if (pollInterval) {
            clearInterval(pollInterval);
            pollInterval = null;
        }

        await window.loadMeeting(jobId);
        pollInterval = window.setInterval(async () => {
            const res = await fetch(`${API_BASE}/api/status/${jobId}`);
            const data = await res.json();
            updateDetailUI(data);
            if (["structured", "summary_failed", "failed_transcription"].includes(data.status)) {
                clearInterval(pollInterval);
                pollInterval = null;
                fetchHistory();
            }
        }, 3000);
    }

    function triggerDownload(url, filename) {
        const link = document.createElement("a");
        link.href = url;
        if (filename) link.download = filename;
        document.body.appendChild(link);
        link.click();
        link.remove();
    }

    function showToast(message) {
        const container = getEl("toast-container-v9");
        if (!container) return;

        const toast = document.createElement("div");
        toast.className = "toast-v9";
        toast.innerText = message;
        container.appendChild(toast);

        window.setTimeout(() => {
            toast.style.opacity = "0";
        }, 2500);
        window.setTimeout(() => {
            toast.remove();
        }, 3000);
    }

    window.handleTranscriptKey = (event, idx) => {
        if (!isTranscriptEditing || event.key !== "Enter" || !window.lastJobData?.segments_raw) return;
        event.preventDefault();

        const text = event.target.innerText;
        const selection = window.getSelection();
        const cursorPosition = selection?.anchorOffset || text.length;
        const before = text.slice(0, cursorPosition).trim();
        const after = text.slice(cursorPosition).trim();
        if (!after) return;

        const original = window.lastJobData.segments_raw[idx];
        original.text = before;
        const newSeg = { ...original, text: after, start: Number(original.start || 0) + 0.01 };
        window.lastJobData.segments_raw.splice(idx + 1, 0, newSeg);
        updateDetailUI(window.lastJobData);
        saveTranscriptToServer();
    };

    window.handleSpeakerRename = async (rawId, nextName) => {
        const trimmed = String(nextName || "").trim();
        activeSpeakerRenameId = null;
        if (!trimmed) {
            syncSpeakerMapToJobData(window.lastJobData);
            updateDetailUI(window.lastJobData);
            return;
        }

        const currentConfig = getSpeakerConfig(rawId);
        speakerMap[rawId] = { ...currentConfig, name: trimmed };
        syncSpeakerMapToJobData(window.lastJobData);
        updateDetailUI(window.lastJobData);
        await saveTranscriptToServer();
    };

    window.handleSpeakerColorChange = async (rawId, nextColor) => {
        const normalizedColor = String(nextColor || "").trim();
        if (!/^#[0-9a-fA-F]{6}$/.test(normalizedColor)) return;
        const currentConfig = getSpeakerConfig(rawId);
        speakerMap[rawId] = { ...currentConfig, color: normalizedColor };
        autoSpeakerColorMap[String(rawId || "").trim()] = normalizedColor;
        syncSpeakerMapToJobData(window.lastJobData);
        updateDetailUI(window.lastJobData);
        await saveTranscriptToServer();
    };

    window.loadMeeting = async (jobId) => {
        if (pollInterval) {
            clearInterval(pollInterval);
            pollInterval = null;
        }

        const res = await fetch(`${API_BASE}/api/status/${jobId}`);
        const data = await res.json();
        showView("result-view");
        updateDetailUI(data);
    };

    window.handleRowClick = (_event, jobId) => {
        window.loadMeeting(jobId);
    };

    window.renameMeetingFromCard = async (jobId) => {
        const items = await fetch(`${API_BASE}/api/recent`).then((res) => res.json()).catch(() => []);
        const currentItem = items.find((item) => item.job_id === jobId) || {};
        const nextName = window.prompt("회의 제목을 입력해 주세요.", currentItem.original_filename || currentItem.title || "");
        if (nextName === null || !nextName.trim()) return;
        const res = await fetch(`${API_BASE}/api/jobs/${jobId}/rename`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ new_name: nextName.trim() }),
        });
        if (!res.ok) {
            showToast("제목 변경에 실패했습니다.");
            return;
        }
        if (window.lastJobData?.job_id === jobId) {
            window.lastJobData.original_filename = nextName.trim();
            updateDetailUI(window.lastJobData);
        }
        showToast("회의 제목을 변경했습니다.");
        fetchHistory();
    };

    window.deleteMeetingFromCard = async (jobId) => {
        const confirmed = window.confirm("이 회의 기록을 삭제할까요?");
        if (!confirmed) return;

        // [WINDOWS FIX] Stop audio player to release file lock before deletion
        const audioPlayer = getEl("audio-player");
        if (audioPlayer && currentJobId === jobId) {
            audioPlayer.pause();
            audioPlayer.src = "";
            audioPlayer.load();
        }

        try {
            const res = await fetch(`${API_BASE}/api/jobs/${jobId}`, { method: "DELETE" });
            if (!res.ok) {
                const errData = await res.json();
                showToast(`회의 삭제에 실패했습니다: ${errData.detail || "알 수 없는 오류"}`);
                return;
            }
            if (window.lastJobData?.job_id === jobId) {
                currentJobId = null;
                window.lastJobData = null;
                showView("home-view");
            }
            showToast("회의 기록을 삭제했습니다.");
            fetchHistory();
        } catch (error) {
            console.error("Delete failed", error);
            showToast("서버 연결 실패로 삭제하지 못했습니다.");
        }
    };

    document.addEventListener("DOMContentLoaded", () => {
        const bind = (id, fn) => {
            const el = getEl(id);
            if (el) el.onclick = fn;
        };

        bind("nav-home", () => {
            showView("home-view");
            fetchHistory();
        });
        bind("nav-list", () => {
            showView("archive-view");
            fetchHistory();
        });
        bind("back-to-prev", () => {
            showView(currentListView || "archive-view");
            fetchHistory();
        });
        bind("hero-start-rec", beginRecording);
        bind("nav-start-rec-side", beginRecording);
        bind("stop-btn", stopRecording);
        bind("btn-view-now", () => {
            showView("archive-view");
            fetchHistory();
        });

        bind("btn-edit-trans", async () => {
            if (isTranscriptEditing) {
                setTranscriptEditing(false);
                await window.loadMeeting(currentJobId);
                return;
            }
            setTranscriptEditing(true);
            showToast("편집 모드입니다. Enter로 발화를 분리할 수 있습니다.");
        });
        bind("btn-save-trans", async () => {
            await saveTranscriptToServer();
            setTranscriptEditing(false);
            updateDetailUI(window.lastJobData);
        });
        bind("btn-retry-stt", async () => {
            if (!currentJobId) return;
            const res = await fetch(`${API_BASE}/api/jobs/${currentJobId}/retry-transcription`, { method: "POST" });
            if (res.ok) {
                showToast("재변환을 시작했습니다.");
                startPolling(currentJobId);
            }
        });
        bind("btn-regenerate-summary", async () => {
            if (!currentJobId) return;
            const res = await fetch(`${API_BASE}/api/jobs/${currentJobId}/retry-summary`, { method: "POST" });
            if (res.ok) {
                showToast("회의 요약을 다시 생성합니다.");
                startPolling(currentJobId);
            }
        });
        bind("btn-retry-sum", async () => {
            if (!currentJobId) return;
            const res = await fetch(`${API_BASE}/api/jobs/${currentJobId}/retry-summary`, { method: "POST" });
            if (res.ok) {
                showToast("회의 요약을 다시 생성합니다.");
                startPolling(currentJobId);
            }
        });
        bind("btn-down-audio", () => {
            if (!currentJobId) return;
            triggerDownload(`${API_BASE}/api/jobs/${currentJobId}/audio/download`);
        });
        bind("btn-copy-sum", async () => {
            if (!window.lastJobData) return;
            await navigator.clipboard.writeText(buildSummaryMarkdown(window.lastJobData));
            showToast("회의록 Markdown을 복사했습니다.");
        });
        bind("btn-down-sum", () => {
            if (!window.lastJobData) return;
            const blob = new Blob([buildSummaryMarkdown(window.lastJobData)], { type: "text/markdown;charset=utf-8" });
            triggerDownload(URL.createObjectURL(blob), `${window.lastJobData.original_filename || "meeting"}-minutes.md`);
        });
        bind("btn-copy-trans", async () => {
            if (!window.lastJobData?.segments_raw) return;
            const text = window.lastJobData.segments_raw
                .map((seg) => `${getDisplaySpeakerName(seg.speaker || "SPEAKER_00")} (${seg.speaker || "SPEAKER_00"}): ${seg.text || ""}`)
                .join("\n\n");
            await navigator.clipboard.writeText(text);
            showToast("음성 기록을 복사했습니다.");
        });
        bind("btn-down-trans", () => {
            if (!window.lastJobData?.segments_raw) return;
            const transcript = window.lastJobData.segments_raw
                .map((seg) => `${getDisplaySpeakerName(seg.speaker || "SPEAKER_00")} (${seg.speaker || "SPEAKER_00"})\n${seg.text || ""}`)
                .join("\n\n");
            const blob = new Blob([transcript], { type: "text/plain;charset=utf-8" });
            triggerDownload(URL.createObjectURL(blob), `${window.lastJobData.original_filename || "meeting"}-transcript.txt`);
        });
        bind("btn-edit-title", async () => {
            if (!currentJobId || !window.lastJobData) return;
            const nextName = window.prompt("회의 제목을 입력해 주세요.", window.lastJobData.original_filename || "");
            if (nextName === null || !nextName.trim()) return;
            const res = await fetch(`${API_BASE}/api/jobs/${currentJobId}/rename`, {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ new_name: nextName.trim() }),
            });
            if (res.ok) {
                window.lastJobData.original_filename = nextName.trim();
                updateDetailUI(window.lastJobData);
                fetchHistory();
            }
        });

        ["file-input-hero", "file-input-side"].forEach((id) => {
            const input = getEl(id);
            if (!input) return;
            input.onchange = (event) => {
                const file = event.target.files?.[0];
                handleFileUpload(file);
                event.target.value = "";
            };
        });

        getEl("transcript-container")?.addEventListener("keydown", (event) => {
            const block = event.target.closest(".speaker-text-v9");
            if (!block) return;
            window.handleTranscriptKey(event, Number(block.dataset.segIdx));
        });
        getEl("transcript-container")?.addEventListener("change", (event) => {
            const select = event.target.closest(".speaker-select-v9");
            if (!select || !window.lastJobData?.segments_raw) return;
            const idx = Number(select.dataset.segIdx);
            if (!Number.isInteger(idx) || !window.lastJobData.segments_raw[idx]) return;
            window.lastJobData.segments_raw[idx].speaker = select.value;
            syncSpeakerMapToJobData(window.lastJobData);
            updateDetailUI(window.lastJobData);
            saveTranscriptToServer();
        });
        getEl("speaker-mgmt-bar")?.addEventListener("click", (event) => {
            const chip = event.target.closest("[data-speaker-chip]");
            if (!chip) return;
            const colorTrigger = event.target.closest("[data-speaker-color-trigger]");
            const input = event.target.closest("[data-speaker-input]");
            const colorInput = event.target.closest("[data-speaker-color-input]");
            if (input || colorInput) return;
            if (colorTrigger) {
                pendingSpeakerColorPickerId = colorTrigger.dataset.speakerColorTrigger;
            }
            activeSpeakerRenameId = chip.dataset.speakerChip;
            updateDetailUI(window.lastJobData);
        });
        getEl("speaker-mgmt-bar")?.addEventListener("input", async (event) => {
            const colorInput = event.target.closest("[data-speaker-color-input]");
            if (!colorInput) return;
            await window.handleSpeakerColorChange(colorInput.dataset.speakerColorInput, colorInput.value);
        });
        getEl("speaker-mgmt-bar")?.addEventListener("change", async (event) => {
            const colorInput = event.target.closest("[data-speaker-color-input]");
            if (!colorInput) return;
            await window.handleSpeakerColorChange(colorInput.dataset.speakerColorInput, colorInput.value);
        });
        getEl("speaker-mgmt-bar")?.addEventListener("keydown", async (event) => {
            const input = event.target.closest("[data-speaker-input]");
            if (!input) return;
            if (event.key === "Enter") {
                event.preventDefault();
                await window.handleSpeakerRename(input.dataset.speakerInput, input.value);
            } else if (event.key === "Escape") {
                activeSpeakerRenameId = null;
                updateDetailUI(window.lastJobData);
            }
        });
        getEl("speaker-mgmt-bar")?.addEventListener("focusout", async (event) => {
            const input = event.target.closest("[data-speaker-input]");
            if (!input) return;
            const nextTarget = event.relatedTarget;
            if (nextTarget && nextTarget.closest?.("[data-speaker-color-input]")) return;
            await window.handleSpeakerRename(input.dataset.speakerInput, input.value);
        });
        getEl("workspace-tabs")?.addEventListener("click", (event) => {
            const button = event.target.closest("[data-workspace-tab]");
            if (!button) return;
            setWorkspaceTab(button.dataset.workspaceTab);
        });

        [getEl("home-recent-list"), getEl("archive-full-list")].forEach((container) => {
            container?.addEventListener("click", (event) => {
                const renameButton = event.target.closest("[data-card-rename]");
                if (renameButton) {
                    event.stopPropagation();
                    window.renameMeetingFromCard(renameButton.dataset.cardRename);
                    return;
                }
                const deleteButton = event.target.closest("[data-card-delete]");
                if (deleteButton) {
                    event.stopPropagation();
                    window.deleteMeetingFromCard(deleteButton.dataset.cardDelete);
                    return;
                }
                const card = event.target.closest("[data-job-id]");
                if (!card) return;
                window.handleRowClick(event, card.dataset.jobId);
            });
        });

        showView("home-view");
        setWorkspaceTab("transcript");
        fetchHistory();
    });
})();
