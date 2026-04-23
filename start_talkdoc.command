#!/bin/bash

# TALKDOC Startup Script v3.6 (Stable Environment)
echo "------------------------------------------"
echo "   TalkToDoc (v3.6 Stable) 시작 중...   "
echo "------------------------------------------"

# [CRITICAL FIX] Prevent OpenMP Duplicate Library Crash on macOS
export KMP_DUPLICATE_LIB_OK=TRUE

# 1. Kill existing backend on port 8000
echo "[1/4] 기존 서버 종료 및 포트 정리..."
PORT_PID=$(lsof -t -i:8000)
if [ ! -z "$PORT_PID" ]; then
    kill -9 $PORT_PID
    sleep 2
fi

# 2. Start Backend
echo "[2/4] 최신 백엔드 서버 구동..."
cd "$(dirname "$0")/backend"
python3 main.py > ../logs/backend_server.log 2>&1 &
BACKEND_PID=$!

# 3. Wait and Verify
echo "[3/4] 시스템 안정화 확인 중..."
sleep 5
if lsof -i:8000 > /dev/null; then
    echo "✅ 서버가 정상적으로 실행되었습니다. (PID: $BACKEND_PID)"
    echo "[4/4] 브라우저 오픈..."
    open "http://localhost:8000"
else
    echo "❌ 서버 실행 실패! logs/backend_server.log를 확인하세요."
    exit 1
fi
