# gemini-local-mcp

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![Cloudflare Workers](https://img.shields.io/badge/Cloudflare-Workers%20Free%20Tier-F38020?logo=cloudflare&logoColor=white)](https://workers.cloudflare.com/)
[![OAuth 2.1](https://img.shields.io/badge/Auth-OAuth%202.1%20%2B%20PKCE%20S256-10B981)](cloudflare-worker/src/oauth.ts)
[![Python 3.9+](https://img.shields.io/badge/Python-3.9%2B-3776AB?logo=python&logoColor=white)](local-agent/requirements.txt)

将你的本地电脑（macOS / Linux / Windows）安全地接入 **Gemini 自定义连接器** 或 **Gemini CLI** 的开源 MCP 服务器。基于 **Cloudflare Workers 免费版 + SQLite Durable Object** 中继，无需公网 IP 或端口映射；内置 **标准 OAuth 2.1（PKCE S256 + DCR）**、**目录沙箱白名单**、**高危命令二次确认** 与 **Computer Use（截图直链 + 键鼠控制）**。

---

## 架构概览

```mermaid
flowchart LR
  A["Gemini Web / App / CLI<br/>(MCP Client)"] -- "HTTPS /mcp<br/>OAuth 2.1 / Bearer" --> B["Cloudflare Worker<br/>(Free Tier)"]
  B <--> C["LocalBridgeDO<br/>(SQLite Durable Object)<br/>WebSocket 中继 + 30min 截图托管"]
  C <-- "wss://.../ws/agent<br/>(本地主动出站长连接)" --> D["Local Agent (Python)<br/>家目录 & 外置硬盘沙箱<br/>危险命令二次确认<br/>Computer Use 截图与键鼠"]
```

### 核心特性
- **开箱即用的 OAuth 2.1**：无状态 HMAC-SHA256 签名，零额外 KV/R2 依赖，完美兼容 Gemini Custom App（`/.well-known/oauth-protected-resource`、`/.well-known/oauth-authorization-server`、`/oauth/register`、`/oauth/authorize`、`/oauth/token`），同时兼容 Gemini CLI 的静态 Bearer Token。
- **截图双通道回传**：`screenshot` 会将图片上传至 Cloudflare Worker（默认存入 Durable Object SQLite 并在 30 分钟后自动清理，也支持可选绑定 R2），同时返回 **MCP 内联图片**与**带签名 Token 的 HTTPS 直链**。
- **零公网暴露**：本地代理通过 `wss://.../ws/agent` 主动反向长连接至你自己的 Worker，支持断线指数退避重连。
- **默认安全沙箱**：文件工具仅允许访问**家目录 (`~`)** 与**外置硬盘**（macOS `/Volumes/*`、Linux `/media/*` 与 `/mnt/*`），系统目录与 `../` 路径穿越一律拦截。
- **危险命令二次确认**：`run_command` 检测 `rm -rf`、`sudo`、`dd`、`diskutil`、`chmod -R`、`git push --force` 及沙箱外路径，命中后返回 `confirmation_id`，需用户确认后再调用 `confirm_command` 执行。

---

## 3 步极速部署

### 1. 一键部署 Cloudflare Worker

```bash
cd gemini-local-mcp/cloudflare-worker
npx wrangler login
cd .. && ./deploy-worker.sh
```

脚本会自动安装依赖、生成强随机 `AGENT_SECRET` 与 `MCP_AUTH_TOKEN`（保存在 `.deploy-secrets.env`，已加入 `.gitignore`）、上传密钥至 Cloudflare，并自动生成 `local-agent/.env`。

> **网络慢？** 可先在 `cloudflare-worker/` 执行 `npm install --registry=https://registry.npmmirror.com --no-audit --no-fund`，再运行 `./deploy-worker.sh`。

### 2. 启动本地代理

- **macOS / Linux**：
  ```bash
  ./start-local.sh
  ```
  > 默认使用华为云 PyPI 源并显示安装进度；如需切换其他源，可自行在 `.venv` 中 `pip install -i <镜像源> -r local-agent/requirements.txt`。
  > **macOS 首次使用截图与键鼠控制**：请在「系统设置 → 隐私与安全性」中为终端开启 **屏幕录制** 和 **辅助功能** 权限。
- **Windows**：
  ```powershell
  .\start-local.ps1
  ```

### 3. 接入 Gemini

#### 方式 A：Gemini 网页版 / 客户端（Custom App）
1. 打开 [Gemini 自定义连接器页面](https://gemini.google.com/customize/connectors) → 点击 **+ Custom**。
2. 填入 `https://<你的子域名>.workers.dev/mcp`（**Additional settings** 留空，自动走动态注册 DCR）。
3. 点击 **Next** 跳转授权页，输入 `MCP_AUTH_TOKEN`（查看命令：`cat ~/gemini-local-mcp/.deploy-secrets.env`）点击「授权并连接」即可。

#### 方式 B：Gemini CLI
在 `~/.gemini/settings.json` 中添加：
```json
{
  "mcpServers": {
    "local-mac": {
      "httpUrl": "https://<你的子域名>.workers.dev/mcp",
      "headers": {
        "Authorization": "Bearer <你的MCP_AUTH_TOKEN>"
      }
    }
  }
}
```

---

## 内置 MCP 工具（15 个）

| 分类 | 工具名 | 说明 |
| :--- | :--- | :--- |
| 文件系统 | `read_file` / `write_file` / `edit_file` | 读取（带行号）、写入/追加、精确替换文本（受沙箱限制） |
| 文件系统 | `list_directory` / `search_files` | 列目录、按关键字/通配符搜索文件 |
| 终端 | `run_command` / `confirm_command` | 异步执行命令；高危命令返回 `confirmation_id`，确认后放行 |
| Computer Use | `get_screen_info` | 获取显示器数量、逻辑分辨率与缩放比例 |
| Computer Use | `screenshot` | 全屏/区域截图并上传云端，返回内联图与签名 HTTPS URL |
| Computer Use | `mouse_click` / `mouse_move` / `mouse_drag` / `mouse_scroll` | 点击/双击/右键、移动、拖拽滑动、滚轮滚动（支持缩放坐标映射） |
| Computer Use | `keyboard_type` / `keyboard_hotkey` | 文本输入（中文自动走剪贴板粘贴）与组合快捷键 |

---

## 安全规则与环境变量

`local-agent/.env` 支持以下配置项：

- `WORKER_HTTP_URL` / `WORKER_WS_URL`：Worker 的 HTTPS 与 WSS（`/ws/agent`）地址。
- `AGENT_SECRET`：本地代理与 Worker 之间的鉴权密钥。
- `EXTRA_ALLOWED_DIRS`：额外允许访问的目录（逗号分隔，默认留空）。
- `SCREENSHOT_MAX_WIDTH`：截图最大宽度（默认 `1440`）。
- `COMMAND_TIMEOUT`：终端命令超时时间秒数（默认 `30`）。
- `PYAUTOGUI_FAILSAFE`：鼠标移至左上角紧急中止（默认 `true`）。

---

## 本地测试与校验

```bash
# Cloudflare Worker 类型检查
cd cloudflare-worker && npm run typecheck

# Local Agent 语法与安全沙箱单元测试
python3 -m py_compile local-agent/*.py tests/*.py
PYTHONPATH=local-agent python3 -m unittest -v tests/test_security.py

# 部署脚本语法检查
bash -n deploy-worker.sh start-local.sh
```

---

## 常见问题 (FAQ)

- **`curl https://<worker>/.well-known/oauth-protected-resource` 返回 404**：确保 `cloudflare-worker/src/` 包含 `oauth.ts` 且 `index.ts` 已挂载 5 个 OAuth 路由，然后执行 `npx wrangler deploy`。
- **手动启动 `agent.py` 报 `No module named 'websockets'`**：请使用虚拟环境启动 `.venv/bin/python agent.py`，或直接运行 `./start-local.sh`。
- **找不到 `.deploy-secrets.env`**：它是以 `.` 开头的隐藏文件，在终端运行 `cat ~/gemini-local-mcp/.deploy-secrets.env` 查看，或在访达按 `Command + Shift + .` 显示隐藏文件。
- **需要绑定 R2 长期存储截图？**：取消 `cloudflare-worker/wrangler.toml` 中 `[[r2_buckets]]` 的注释即可自动切换至 R2。

---

## License

[MIT](LICENSE)
