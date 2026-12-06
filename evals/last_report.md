# MyNote Prompt 评测报告

- **测试时间**：2026-12-05 21:09:42
- **测试模型**：`qwen3.5:4b`（`num_ctx=2048`, `think=False`）
- **评测汇总**：**总计：1/1 通过 | 总耗时 14.0s**

## ✅ PASS `case_02_env_vars_and_deploy` — 无具体值的环境变量名 + Git/SCP 部署脚本（防误判凭据 & 防丢行）
- **耗时与吞吐**：`14.0s`（输入 445 tok → 输出 96 tok · 14.4 tok/s）
- **设计意图**：仅有变量名无真实密码值不能进 credentials，且三个变量名必须保留在 notes 或 unclassified 中不可丢失
- **自动断言**：
  - ✅ credentials 数量 <= 0 (实际: 0)
  - ✅ schedules 数量 <= 0 (实际: 0)
  - ✅ notes 数量 >= 1 (实际: 2)
  - ✅ 防幻觉原文强校验通过 (any_needs_review=False)
  - ✅ 信息守恒保留 `SERVER_HOST`
  - ✅ 信息守恒保留 `SERVER_USER`
  - ✅ 信息守恒保留 `SSH_PRIVATE_KEY`
  - ✅ 信息守恒保留 `git push -u origin main`
  - ✅ 信息守恒保留 `scp .env.local root@192.255.215.29`

**输入原文：**
```text
SERVER_HOST
SERVER_USER
SSH_PRIVATE_KEY

git init
git add .
git commit -m "first commit"
git push -u origin main

scp .env.local root@192.255.215.29
```
**模型拆解结果：**
```json
{
  "credentials": [],
  "schedules": [],
  "notes": [
    {
      "title": "Git 初始化与部署脚本",
      "tags": [
        "git",
        "scp"
      ]
    },
    {
      "title": "服务器配置变量",
      "tags": [
        "server"
      ]
    }
  ],
  "bookmarks": [],
  "unclassified": []
}
```
**人工反馈（好不好 / 哪里需要调 Prompt）：** _（待填写）_
