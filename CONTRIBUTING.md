# Contributing

感谢你关注并参与改进 **gemini-local-mcp**！

## 开发与校验

1. **Cloudflare Worker 类型检查**：
   ```bash
   cd cloudflare-worker
   npm install
   npm run typecheck
   ```
2. **Local Agent 语法与安全测试**：
   ```bash
   python3 -m py_compile local-agent/*.py
   PYTHONPATH=local-agent python3 -m unittest -v tests/test_security.py
   ```
3. **Shell 脚本语法检查**：
   ```bash
   bash -n deploy-worker.sh start-local.sh
   ```

## 提交规范

- 涉及 `security.py`、`oauth.ts` 或 `durable_object.ts` 的改动必须附带对应说明与测试。
- 严禁提交 `.deploy-secrets.env`、`local-agent/.env` 或任何真实 Token/URL。
