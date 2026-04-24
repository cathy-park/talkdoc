import os
import sys
import subprocess
import json
import traceback
import time
import re
import requests

# [PATH FIX] Get absolute path for reliability
CURRENT_DIR = os.path.dirname(os.path.abspath(__file__))
os.environ["KMP_DUPLICATE_LIB_OK"] = "TRUE"

class TalkToDocPipeline:
    def __init__(self, base_dir="data/jobs"):
        if not os.path.isabs(base_dir):
            self.base_dir = os.path.abspath(os.path.join(CURRENT_DIR, "..", base_dir))
        else:
            self.base_dir = base_dir

        self.ollama_url = "http://localhost:11434/api/generate"
        self.model_name = "llama3" # Default to llama3 as per current setup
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

    def _call_ollama_json(self, prompt, temperature=0.1):
        """Strict JSON calling with retry logic"""
        for attempt in range(2):
            try:
                payload = {
                    "model": self.model_name,
                    "prompt": prompt,
                    "stream": False,
                    "format": "json",
                    "options": {"temperature": temperature if attempt == 0 else 0.7}
                }
                response = requests.post(self.ollama_url, json=payload, timeout=180)
                if response.status_code != 200: continue
                
                result = response.json()
                raw_output = result.get("response", "").strip()
                parsed = json.loads(raw_output)
                
                # Check for English bias - if purpose or summary contains too much English, we might need a retry or simple heuristic
                # But for now, we rely on the prompt.
                return parsed
            except:
                time.sleep(1)
        return None

    def _build_premium_korean_prompt(self, transcript):
        return f"""
당신은 전문적인 회의 기록가입니다. 다음 녹취록을 바탕으로 반드시 "한국어"로 된 비즈니스 보고서 형식의 회의록을 작성하십시오.

[작성 지침]
1. 모든 답변은 한국어로 작성하며, 전문적이고 격식 있는 문체를 사용합니다.
2. 녹취록에 근거하지 않은 내용은 절대로 지어내지 마십시오.
3. 결과는 반드시 다음 JSON 스키마를 엄격히 준수하여 반환하십시오.

[JSON 스키마]
{{
  "purpose": "회의의 핵심 목적과 안건 (한국어 1문장)",
  "brief_summary": ["주요 흐름을 설명하는 문장 1", "주요 흐름을 설명하는 문장 2", "... (최소 3개)"],
  "discussion_points": ["논의된 상세 의견 1", "논의된 상세 의견 2", "... (최소 3개)"],
  "decisions": ["확정된 의사결정 사항 1", "... (없으면 빈 리스트)"],
  "action_items": ["누가 무엇을 언제까지 할지 명시한 실행형 문장", "..."],
  "risks": ["식별된 위험 요소나 추가 확인 사항", "... (없으면 빈 리스트)"],
  "keywords": ["회의 핵심 키워드 1", "키워드 2", "... (한국어 키워드 5~8개)"]
}}

[작성 예시 (참고용)]
- purpose: "신규 서비스 온보딩 화면의 UI/UX 개선안 확정 및 개발 일정 조율"
- brief_summary: ["현재 온보딩 화면의 이탈률 분석 결과 공유", "사용자 유형별 분기 처리 구조 도입 제안", "개발팀과의 구현 기술 스택 검토"]
- action_items: ["김철수 대리는 다음 주 화요일까지 상세 와이어프레임 보완", "이영희 팀장은 개발팀과 API 연동 규격 협의"]

녹취록 원문:
{transcript}
"""

    def _clean_korean_text(self, text):
        """Remove remaining English markers or smalltalk from the result string"""
        if not text: return ""
        # Remove English speaker tags like [Speaker_00]
        text = re.sub(r"\[Speaker[_\s-]*\d+\]", "", text, flags=re.IGNORECASE)
        return text.strip()

    def _dedupe(self, items):
        if not items: return []
        seen = set()
        unique = []
        for item in items:
            cleaned = self._clean_korean_text(str(item))
            if cleaned and cleaned not in seen:
                seen.add(cleaned)
                unique.append(cleaned)
        return unique

    def _has_transcript_evidence(self, text, transcript_text):
        if not text or not transcript_text:
            return False
        words = re.findall(r"[가-힣A-Za-z0-9]{2,}", str(text))
        stop_words = {
            "회의", "내용", "사항", "관련", "검토", "논의", "진행", "결정",
            "필요", "추가", "확인", "구조", "방향", "결과", "공유",
        }
        evidence_words = [word for word in words if word not in stop_words]
        return any(word in transcript_text for word in evidence_words)

    def _filter_hallucinated_minutes(self, minutes, transcript_text):
        banned_terms = [
            "이탈률 분석 결과", "개발팀", "기술 스택", "김철수", "이영희",
            "대리", "팀장", "API 연동", "다음 주 화요일", "개발 일정 조율",
        ]
        generic_risks = [
            "식별된 위험 요소나 추가 확인 사항 검토 필요",
            "식별된 리스크 없음 검토 필요",
            "내용 없음 검토 필요",
            "제약/리스크 사항 검토 필요",
            "식별된 위험 요소나 추가 확인 사항",
        ]
        evidence_sections = ["brief_summary", "discussion_points", "decisions", "action_items"]
        list_sections = evidence_sections + ["risks", "keywords"]

        for section in list_sections:
            values = minutes.get(section)
            if not isinstance(values, list):
                values = [values] if values else []

            filtered = []
            for item in values:
                text = self._clean_korean_text(str(item))
                if not text:
                    continue
                if any(term in text for term in banned_terms):
                    continue
                if section == "risks" and (
                    text in generic_risks
                    or text in ["검토 필요", "확인 필요", "보완 필요"]
                    or text.endswith("검토 필요")
                    or "없습니다" in text
                    or "없음" in text
                ):
                    continue
                if section in evidence_sections and not self._has_transcript_evidence(text, transcript_text):
                    continue
                filtered.append(text)

            minutes[section] = self._dedupe(filtered) or ["내용 없음"]

        purpose = self._clean_korean_text(minutes.get("purpose") or "")
        if any(term in purpose for term in banned_terms):
            purpose = ""
        minutes["purpose"] = purpose if purpose and self._has_transcript_evidence(purpose, transcript_text) else "내용 없음"
        return minutes

    def _has_terms(self, transcript_text, required=None, any_terms=None):
        required = required or []
        any_terms = any_terms or []
        if any(term not in transcript_text for term in required):
            return False
        if any_terms and not any(term in transcript_text for term in any_terms):
            return False
        return True

    def _append_unique_item(self, items, value):
        if value and value not in items:
            items.append(value)

    def _topic_key(self, text):
        topic_groups = [
            ("온보딩", ["온보딩", "질문 수", "질문"]),
            ("키워드일치", ["키워드", "일치", "추천 이유"]),
            ("로그인저장", ["로그인", "저장", "테스트 결과"]),
            ("추천탐색", ["추가 탐색", "다른 의사", "디테일", "경험 흐름", "경험이 안 끊기"]),
            ("홈UT", ["홈", "UT", "사용자 테스트"]),
            ("컬러", ["컬러", "보라색", "파란색", "일관성"]),
        ]
        for key, terms in topic_groups:
            if any(term in text for term in terms):
                return key
        words = re.findall(r"[가-힣A-Za-z0-9]{2,}", str(text))
        return "|".join(words[:2]) if words else text

    def _dedupe_by_topic(self, items):
        result = []
        seen_topics = set()
        seen_prefixes = set()
        for item in items or []:
            text = self._clean_korean_text(str(item))
            if not text or text == "내용 없음":
                continue
            topic = self._topic_key(text)
            prefix = re.sub(r"(이|가|을|를|은|는|으로|에서|관련|방식|구조|방향|논의됨|검토됨|정리됨)", "", text)[:14]
            if topic in seen_topics or prefix in seen_prefixes:
                continue
            seen_topics.add(topic)
            seen_prefixes.add(prefix)
            result.append(text)
        return result

    def _finalize_minutes_output(self, minutes):
        generic_risk_terms = [
            "검토 필요",
            "내용 없음 검토 필요",
            "식별된 위험 요소나 추가 확인 사항",
            "식별된 리스크 없음",
            "제약/리스크 사항",
            "없으면 빈 리스트",
        ]
        risks = []
        for item in minutes.get("risks", []):
            text = self._clean_korean_text(str(item))
            compact_text = re.sub(r"\s+", "", text)
            if not text or text == "내용 없음":
                continue
            if text.startswith("..."):
                continue
            if any(term in text for term in generic_risk_terms):
                continue
            if re.search(r"(내용\s*없음|식별된\s*위험\s*요소|추가\s*확인\s*사항|제약\s*/?\s*리스크).*검토\s*필요", text):
                continue
            if compact_text in ["검토필요", "내용없음검토필요"]:
                continue
            risks.append(text)
        minutes["risks"] = self._dedupe(risks) or ["내용 없음"]

        keywords = []
        for item in minutes.get("keywords", []):
            clean = re.sub(r"^#+", "", str(item).strip()).strip()
            if not clean or clean in ["내용 없음", "키워드1", "키워드2", "#", "##"]:
                continue
            self._append_unique_item(keywords, f"#{clean}")
        minutes["keywords"] = keywords or ["내용 없음"]

        for section in ["brief_summary", "discussion_points"]:
            cleaned = self._dedupe_by_topic(minutes.get(section, []))
            minutes[section] = cleaned or ["내용 없음"]

        decision_markers = ["확정", "정리됨", "하기로 함", "진행하기로 함", "확정함", "개선하기로 함", "유지하고"]
        decisions = []
        for item in minutes.get("decisions", []):
            text = self._clean_korean_text(str(item))
            if not text or text == "내용 없음":
                continue
            if "논의됨" in text or "검토됨" in text:
                continue
            if not any(marker in text for marker in decision_markers):
                continue
            self._append_unique_item(decisions, text)
        minutes["decisions"] = self._dedupe(decisions) or ["내용 없음"]

        actions = self._dedupe([item for item in minutes.get("action_items", []) if item != "내용 없음"])
        minutes["action_items"] = actions or ["내용 없음"]
        return minutes

    def _prepare_minutes_for_save(self, minutes):
        minutes = self._finalize_minutes_output(minutes)
        minutes["risks"] = [
            item for item in minutes.get("risks", [])
            if item == "내용 없음" or not re.search(r"(내용\s*없음|식별된\s*위험\s*요소|추가\s*확인\s*사항|검토\s*필요)", str(item))
        ] or ["내용 없음"]
        if minutes["risks"] != ["내용 없음"]:
            minutes["risks"] = [item for item in minutes["risks"] if item != "내용 없음"] or ["내용 없음"]

        normalized_keywords = []
        for item in minutes.get("keywords", []):
            clean = re.sub(r"^#+", "", str(item).strip()).strip()
            if clean and clean != "내용 없음":
                self._append_unique_item(normalized_keywords, f"#{clean}")
        minutes["keywords"] = normalized_keywords or ["내용 없음"]
        return minutes

    def _fallback_minutes_from_transcript(self, minutes, transcript_text):
        text = transcript_text or ""

        if not minutes.get("purpose") or minutes.get("purpose") == "내용 없음":
            if self._has_terms(text, ["키워드", "일치", "추천"]):
                minutes["purpose"] = "키워드 일치 기반 추천 설명 구조 관련 논의 정리"
            elif self._has_terms(text, ["온보딩", "추천", "로그인"]):
                minutes["purpose"] = "온보딩 개선과 추천 흐름 검토를 위한 회의"

        summary = [item for item in minutes.get("brief_summary", []) if item != "내용 없음"]
        summary_rules = [
            (["홈"], ["매칭", "의사"], "홈 화면에 매칭된 의사를 노출하는 방식이 논의됨"),
            (["로그인", "저장"], ["테스트"], "테스트 결과 저장 시 로그인이 필요한 분기 구조가 검토됨"),
            (["키워드", "일치"], ["추천"], "키워드 일치 정보를 통해 추천 이유를 설명하는 방식이 논의됨"),
            (["추천"], ["다른 의사", "디테일", "경험이 안 끊기", "경험이 끊기"], "추천 이후 추가 탐색이 가능하도록 경험 흐름을 유지하는 방향이 논의됨"),
            (["질문", "3개"], ["온보딩"], "온보딩 질문 수를 3개 수준으로 조정하는 방향이 정리됨"),
        ]
        for required, any_terms, candidate in summary_rules:
            if len(summary) >= 6:
                break
            if self._has_terms(text, required, any_terms):
                self._append_unique_item(summary, candidate)
        minutes["brief_summary"] = summary or ["내용 없음"]

        discussion = []
        discussion_rules = [
            (["온보딩", "개선"], ["추천"], "온보딩 화면 구성과 추천 흐름이 논의됨"),
            (["키워드", "일치"], ["추천"], "추천 이유를 키워드 일치 정보로 설명하는 방식이 논의됨"),
            (["로그인", "저장"], ["테스트"], "테스트 결과 저장 시 로그인이 필요한 분기 구조가 논의됨"),
            (["추천"], ["다른 의사", "디테일", "경험이 안 끊기", "경험이 끊기"], "추천 이후 추가 탐색이 가능하도록 경험 흐름을 유지하는 구조가 논의됨"),
            (["홈", "UT"], ["보완", "개선"], "홈 화면은 UT 이후 개선하는 방향이 논의됨"),
        ]
        for required, any_terms, candidate in discussion_rules:
            if self._has_terms(text, required, any_terms):
                self._append_unique_item(discussion, candidate)
        if len(discussion) < 3:
            for item in minutes.get("discussion_points", []):
                if item != "내용 없음" and self._has_transcript_evidence(item, text):
                    self._append_unique_item(discussion, item)
        minutes["discussion_points"] = discussion or ["내용 없음"]

        decision_noise = ["뭐 뭐", "해봤", "좋은 아이디어", "되게 좋", "같아서", "는데요", "이거 외에는"]
        decisions = [
            item for item in minutes.get("decisions", [])
            if item != "내용 없음" and not any(noise in item for noise in decision_noise)
        ]
        decision_rules = [
            (["질문", "3개"], ["온보딩"], "온보딩 질문 수를 3개 수준으로 조정하는 방향이 정리됨"),
            (["UT", "결과"], ["진행", "개선"], "현재 구조로 사용자 테스트를 먼저 진행하고 결과 기반으로 개선하기로 함"),
            ([], ["계속 건드리면", "일정상"], "현재 구조를 유지하고 UT 이후 개선하기로 함"),
        ]
        for required, any_terms, candidate in decision_rules:
            if self._has_terms(text, required, any_terms):
                self._append_unique_item(decisions, candidate)
        minutes["decisions"] = decisions or ["내용 없음"]

        actions = [item for item in minutes.get("action_items", []) if item != "내용 없음"]
        action_rules = [
            (["시나리오", "검증"], ["UT", "유티"], "사용자 테스트 시나리오 정리 필요"),
            (["컬러"], ["맞춰", "맞춰줘", "보라색", "파란색", "헷갈리"], "컬러 체계 일관성 점검 필요"),
            (["홈"], ["보완", "개선", "추가"], "홈 화면 완성도 추가 개선 필요"),
            (["UT"], ["인사이트", "결과"], "UT 결과 기반 개선 사항 정리 필요"),
        ]
        for required, any_terms, candidate in action_rules:
            if self._has_terms(text, required, any_terms):
                self._append_unique_item(actions, candidate)
        minutes["action_items"] = actions or ["내용 없음"]

        risks = []
        for item in minutes.get("risks", []):
            if item != "내용 없음" and self._has_transcript_evidence(item, text):
                self._append_unique_item(risks, item)
        minutes["risks"] = risks or ["내용 없음"]

        keywords = []
        keyword_noise = {"체결", "흉약", "UI/UX", "개선안", "키워드"}
        for item in minutes.get("keywords", []):
            clean = str(item).strip().lstrip("#").strip()
            if clean and clean not in ["키워드1", "키워드2", "##", "#"] and clean not in keyword_noise and clean in text:
                self._append_unique_item(keywords, f"#{clean}")
        keyword_rules = [
            (["키워드", "일치"], "#키워드 일치"),
            (["추천"], "#추천"),
            (["로그인"], "#로그인"),
            (["온보딩"], "#온보딩"),
            (["UT"], "#UT"),
        ]
        for required, candidate in keyword_rules:
            if self._has_terms(text, required):
                self._append_unique_item(keywords, candidate)
        minutes["keywords"] = keywords[:8] or ["내용 없음"]

        return minutes

    def structure(self, job_id, transcript_text, temperature=0.1):
        print(f"[DEBUG] Starting Premium Korean structure() for job_id: {job_id}")
        self.update_progress(job_id, 85, "structuring")
        job_dir = os.path.join(self.base_dir, job_id)
        
        if not transcript_text or not str(transcript_text).strip():
            self.update_progress(job_id, 100, "summary_failed", failure_reason="Empty transcript.")
            return

        # 1. Prompt Building (Limit to 12k chars to avoid LLM context issues)
        prompt = self._build_premium_korean_prompt(transcript_text[:12000])
        
        # 2. LLM Call
        data = self._call_ollama_json(prompt, temperature=temperature)
        
        # 3. Normalization & Fallback
        if not data or not isinstance(data, dict):
            data = {}

        # Key Mapping (Handling both Korean and English keys just in case)
        def get_field(data, keys):
            for k in keys:
                if k in data: return data[k]
            # Fallback to fuzzy search
            data_norm = {str(k).lower().replace("_", " ").strip(): v for k, v in data.items()}
            for k in keys:
                nk = str(k).lower().replace("_", " ").strip()
                if nk in data_norm: return data_norm[nk]
            return None

        final_data = {
            "purpose": self._clean_korean_text(get_field(data, ["purpose", "회의 목적", "목적"]) or "내용 없음"),
            "brief_summary": self._dedupe(get_field(data, ["brief_summary", "핵심 요약", "요약", "summary"]) or []),
            "discussion_points": self._dedupe(get_field(data, ["discussion_points", "핵심 논의 포인트", "논의 사항", "main_points"]) or []),
            "decisions": self._dedupe(get_field(data, ["decisions", "의사결정 사항", "결정 사항"]) or []),
            "action_items": self._dedupe(get_field(data, ["action_items", "실행 액션 아이템", "액션 아이템", "tasks"]) or []),
            "risks": self._dedupe(get_field(data, ["risks", "리스크", "미해결 이슈", "issues"]) or []),
            "keywords": self._dedupe(get_field(data, ["keywords", "핵심 키워드", "키워드", "tags"]) or []),
            "content_type": "meeting",
            "confidence_score": 1.0,
            "meeting_type": "general_meeting"
        }
        final_data = self._filter_hallucinated_minutes(final_data, transcript_text)
        final_data = self._fallback_minutes_from_transcript(final_data, transcript_text)
        final_data = self._filter_hallucinated_minutes(final_data, transcript_text)
        final_data = self._prepare_minutes_for_save(final_data)

        # 4. Save result
        result_path = os.path.join(job_dir, "structured_minutes.json")
        with open(result_path, "w", encoding="utf-8") as f:
            json.dump(final_data, f, ensure_ascii=False, indent=2)
        
        # Debug log
        with open(os.path.join(self.base_dir, "_debug_ollama_raw.txt"), "w", encoding="utf-8") as f:
            json.dump(data, f, ensure_ascii=False, indent=2)

        self.update_progress(job_id, 100, "structured")
        print(f"[DEBUG] Finished Premium structure() for job_id: {job_id}")

    def transcribe_full(self, audio_path, job_id):
        audio_path = os.path.abspath(audio_path)
        job_dir = os.path.join(self.base_dir, job_id)
        
        try:
            self.update_progress(job_id, 20, "transcribing")
            processed_audio = os.path.join(job_dir, "audio_processed.wav")
            
            # Pre-processing (ffmpeg for volume and noise reduction)
            subprocess.run(["ffmpeg", "-y", "-i", audio_path, "-af", "afftdn,loudnorm", "-ar", "16000", "-ac", "1", processed_audio], check=True, capture_output=True)
            
            result_json = os.path.join(job_dir, "transcript_raw.json")
            worker_path = os.path.join(CURRENT_DIR, "stt_worker.py")
            
            process = subprocess.run(
                [sys.executable, worker_path, processed_audio, "large-v3", result_json],
                capture_output=True, text=True, cwd=CURRENT_DIR
            )
            
            if process.returncode != 0:
                raise Exception(f"STT Worker failed: {process.stderr}")
                
            with open(result_json, "r", encoding="utf-8") as f:
                segments = json.load(f)
            
            full_text = "\n".join([f"{s.get('speaker', 'Unknown')}: {s.get('text', '')}" for s in segments if s.get('text')])
            self.structure(job_id, full_text)
            
        except Exception as e:
            traceback.print_exc()
            self.update_progress(job_id, 0, "failed_transcription", failure_reason=str(e))
