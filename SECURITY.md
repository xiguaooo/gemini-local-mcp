# Security Policy

## Reporting a Vulnerability

If you discover a security vulnerability in **gemini-local-mcp** (e.g., sandbox bypass, command confirmation bypass, OAuth flaw, or screenshot token leak), please **do not** open a public issue with exploit details.

Instead, report it privately via GitHub Security Advisories (or directly to the repository maintainer). Include:
1. A clear description of the vulnerability and affected file/line.
2. Minimal reproduction steps.
3. Suggested fix if available.

## Security Model Overview

- **Zero Public Port Exposure**: Your local machine connects outbound via `wss://` to your own Cloudflare Worker.
- **Directory Sandbox**: File tools (`read_file`, `write_file`, `edit_file`, `list_directory`, `search_files`) allow only `~` (Home directory), mounted external drives (`/Volumes/*` on macOS, `/media/*` & `/mnt/*` on Linux), and optional `EXTRA_ALLOWED_DIRS`.
- **Dangerous Command Interception**: `run_command` intercepts destructive patterns (`rm -rf`, `sudo`, `dd`, `diskutil`, `chmod -R`, `git push --force`, etc.) and out-of-sandbox paths, returning a short-lived `confirmation_id` requiring explicit user approval via `confirm_command`.
- **OAuth 2.1 + Bearer Auth**: `/mcp` enforces HMAC-SHA256 signed OAuth 2.1 access tokens (PKCE S256 + DCR) or static `MCP_AUTH_TOKEN` Bearer auth.
- **Never Commit Secrets**: `.deploy-secrets.env` and `local-agent/.env` are ignored in `.gitignore`. Rotate `AGENT_SECRET` and `MCP_AUTH_TOKEN` immediately if leaked.
