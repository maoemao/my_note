#!/usr/bin/env bash
set -e

ROOT_DIR="$(cd "$(dirname "$0")" && pwd)"
export PATH="/opt/homebrew/bin:/usr/local/bin:$PATH"

echo "=== MyNote (Stage 1) 本地 & 局域网启动 ==="

# 1. Check Ollama
if ! command -v ollama >/dev/null 2>&1; then
  echo "[提示] 未检测到 ollama 命令，请先安装 Ollama"
else
  if ! curl -s --noproxy '*' http://localhost:11434/api/tags >/dev/null 2>&1; then
    echo "[启动] 正在后台启动 Ollama 服务（已关闭请求日志）..."
    OLLAMA_DEBUG=0 nohup ollama serve >/dev/null 2>&1 &
    sleep 2
  fi
  if ! ollama list | grep -qE "qwen3(\.5)?:4b"; then
    echo "[提示] 尚未检测到 qwen3.5:4b，可执行：ollama pull qwen3.5:4b"
  fi
fi

# 2. Ensure backend venv & deps (auto-recreate if symlink is broken)
VENV_PY="$ROOT_DIR/backend/.venv/bin/python3"
if [ ! -x "$VENV_PY" ] || ! "$VENV_PY" -c "import sys" >/dev/null 2>&1; then
  echo "[修复] 重建 Python 虚拟环境..."
  rm -rf "$ROOT_DIR/backend/.venv"
  python3 -m venv "$ROOT_DIR/backend/.venv"
fi

if ! "$VENV_PY" -c "import fastapi, uvicorn, httpx" >/dev/null 2>&1; then
  echo "[安装] 安装后端依赖..."
  "$VENV_PY" -m pip install -r "$ROOT_DIR/backend/requirements.txt"
fi

# 3. Ensure frontend built
if [ ! -d "$ROOT_DIR/frontend/dist" ]; then
  echo "[构建] 安装前端依赖并构建..."
  cd "$ROOT_DIR/frontend"
  npm install
  npm run build
fi

LAN_IP="$(ipconfig getifaddr en0 2>/dev/null || ipconfig getifaddr en1 2>/dev/null || true)"
echo "[运行] Mac 本机访问：http://localhost:8000"
if [ -n "$LAN_IP" ]; then
  echo "[运行] 手机局域网访问：http://${LAN_IP}:8000 （确保手机与 Mac 在同一 Wi-Fi）"
fi

cd "$ROOT_DIR/backend"
exec "$VENV_PY" -m uvicorn app.main:app --host 0.0.0.0 --port 8000 --reload --reload-dir app
