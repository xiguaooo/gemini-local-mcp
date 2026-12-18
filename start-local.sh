#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
AGENT_DIR="${ROOT_DIR}/local-agent"
VENV_DIR="${AGENT_DIR}/.venv"
ENV_FILE="${AGENT_DIR}/.env"
REQ_FILE="${AGENT_DIR}/requirements.txt"

RED='\033[0;31m'
GREEN='\033[0;32m'
YELLOW='\033[1;33m'
CYAN='\033[0;36m'
NC='\033[0m'

if [ ! -d "$AGENT_DIR" ]; then
  echo -e "${RED}[ERROR]${NC} local-agent/ directory not found at ${AGENT_DIR}" >&2
  exit 1
fi

if ! command -v python3 >/dev/null 2>&1; then
  echo -e "${RED}[ERROR]${NC} python3 is required but not installed." >&2
  exit 1
fi

if [ ! -f "$ENV_FILE" ]; then
  echo -e "${RED}[ERROR]${NC} ${ENV_FILE} not found!" >&2
  echo "Please run ./deploy-worker.sh first (or copy local-agent/.env.example to local-agent/.env and fill in your credentials)." >&2
  exit 1
fi

if [ ! -d "$VENV_DIR" ]; then
  echo -e "${CYAN}[INFO]${NC} Creating Python virtual environment in local-agent/.venv..."
  python3 -m venv "$VENV_DIR"
fi

# shellcheck disable=SC1091
source "${VENV_DIR}/bin/activate"

if [ -f "$REQ_FILE" ]; then
  echo -e "${CYAN}[INFO]${NC} Installing/verifying Python dependencies..."
  python -m pip install -i https://repo.huaweicloud.com/repository/pypi/simple -r "$REQ_FILE"
else
  echo -e "${YELLOW}[WARN]${NC} requirements.txt not found; skipping dependency installation."
fi

if [ "$(uname -s)" = "Darwin" ]; then
  echo ""
  echo -e "${YELLOW}============================================================${NC}"
  echo -e "${YELLOW}  macOS 权限提示 (Screen Recording & Accessibility)${NC}"
  echo -e "${YELLOW}============================================================${NC}"
  echo "  如需使用截图 (screenshot) 和键鼠控制 (Computer Use) 功能，"
  echo "  请在「系统设置 -> 隐私与安全性」中为您的终端应用"
  echo "  (Terminal / iTerm2 / VS Code) 开启以下两项权限："
  echo "    1. 屏幕录制 (Screen Recording)"
  echo "    2. 辅助功能 (Accessibility)"
  echo ""
fi

echo -e "${GREEN}[START]${NC} Starting local-agent (agent.py)..."
cd "$AGENT_DIR"
exec python agent.py "$@"
