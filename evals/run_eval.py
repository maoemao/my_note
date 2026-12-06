#!/usr/bin/env python3
"""
MyNote Prompt 单元测试 & 回归评测脚本 (Golden Dataset Eval Runner)

用法：
  # 跑全量 6 条用例（默认使用当前配置的 qwen3.5:4b）
  backend/.venv/bin/python evals/run_eval.py

  # 指定模型对比测试（例如对比 qwen3.5:2b）
  backend/.venv/bin/python evals/run_eval.py --model qwen3.5:2b

  # 只跑单条用例
  backend/.venv/bin/python evals/run_eval.py --case case_01_cli_watch_commands
"""

import argparse
import asyncio
import json
import sys
from datetime import datetime
from pathlib import Path
from typing import Any

ROOT_DIR = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT_DIR / "backend"))

from app.ai import AI_CONFIG, process_with_ollama, verify_and_normalize  # noqa: E402

CASES_PATH = Path(__file__).resolve().parent / "cases.json"
REPORT_PATH = Path(__file__).resolve().parent / "last_report.md"


def evaluate_assertions(case: dict[str, Any], result: dict[str, Any]) -> list[tuple[bool, str]]:
    exp = case.get("expect") or {}
    checks: list[tuple[bool, str]] = []

    counts = {
        "credentials": len(result.get("credentials") or []),
        "schedules": len(result.get("schedules") or []),
        "notes": len(result.get("notes") or []),
        "bookmarks": len(result.get("bookmarks") or []),
        "unclassified": len(result.get("unclassified") or []),
    }

    for mod in ("credentials", "schedules", "notes", "bookmarks", "unclassified"):
        if f"{mod}_min" in exp:
            ok = counts[mod] >= exp[f"{mod}_min"]
            checks.append((ok, f"{mod} 数量 >= {exp[f'{mod}_min']} (实际: {counts[mod]})"))
        if f"{mod}_max" in exp:
            ok = counts[mod] <= exp[f"{mod}_max"]
            checks.append((ok, f"{mod} 数量 <= {exp[f'{mod}_max']} (实际: {counts[mod]})"))

    if exp.get("no_hallucination"):
        ok = not bool(result.get("any_needs_review"))
        checks.append((ok, f"防幻觉原文强校验通过 (any_needs_review={result.get('any_needs_review')})"))

    if exp.get("credential_exact_values"):
        cred_blob = json.dumps(result.get("credentials") or [], ensure_ascii=False)
        for val in exp["credential_exact_values"]:
            ok = val in cred_blob
            checks.append((ok, f"凭据精准包含 `{val}`"))

    if exp.get("must_preserve_strings"):
        all_blob = json.dumps(result, ensure_ascii=False)
        for s in exp["must_preserve_strings"]:
            ok = s in all_blob
            checks.append((ok, f"信息守恒保留 `{s}`"))

    return checks


async def run_all(model: str, case_filter: str, mock: bool) -> int:
    AI_CONFIG["model"] = model
    cases = json.loads(CASES_PATH.read_text(encoding="utf-8"))
    if case_filter:
        cases = [c for c in cases if case_filter in c["id"]]
        if not cases:
            print(f"未找到匹配的用例: {case_filter}")
            return 1

    print(f"\n=== MyNote Prompt 评测开始 | 模型: {model} | 用例数: {len(cases)} ===\n")

    report_lines = [
        f"# MyNote Prompt 评测报告",
        f"",
        f"- **测试时间**：{datetime.now().strftime('%Y-%m-%d %H:%M:%S')}",
        f"- **测试模型**：`{model}`（`num_ctx={AI_CONFIG['num_ctx']}`, `think={AI_CONFIG['think']}`）",
        f"",
    ]

    passed_cases = 0
    total_ms = 0

    for idx, case in enumerate(cases, 1):
        cid = case["id"]
        name = case["name"]
        raw_text = case["raw_text"]
        print(f"[{idx}/{len(cases)}] 运行 {cid} — {name} ...")

        if mock:
            result = verify_and_normalize(
                {"credentials": [], "schedules": [], "notes": [{"title": name, "tags": ["测试"]}], "bookmarks": [], "unclassified": []},
                raw_text,
                "",
                raw_text,
            )
            elapsed_ms = 1
            trace: list[dict[str, Any]] = []
        else:
            try:
                result, elapsed_ms, _, trace = await asyncio.wait_for(
                    process_with_ollama(raw_text, "", raw_text),
                    timeout=95.0,
                )
            except Exception as e:
                print(f"  ❌ 执行失败: {e}\n")
                report_lines.extend([f"## ❌ {cid}: {name}", f"", f"执行异常：`{e}`", ""])
                continue

        total_ms += elapsed_ms
        checks = evaluate_assertions(case, result)
        all_ok = all(ok for ok, _ in checks)
        if all_ok:
            passed_cases += 1

        model_step = next((t for t in trace if t.get("stage") == "model"), {})
        speed_info = model_step.get("summary", f"{elapsed_ms / 1000:.1f}s")
        status_icon = "✅ PASS" if all_ok else "❌ FAIL"
        print(f"  {status_icon} | {elapsed_ms / 1000:.1f}s | {speed_info}")
        for ok, msg in checks:
            print(f"    {'✓' if ok else '✗'} {msg}")
        print()

        # Compact view of extracted items (without repeating full raw text in notes)
        compact_out = {
            "credentials": result["credentials"],
            "schedules": result["schedules"],
            "notes": [{"title": n["title"], "tags": n["tags"]} for n in result["notes"]],
            "bookmarks": result["bookmarks"],
            "unclassified": result["unclassified"],
        }

        report_lines.extend(
            [
                f"## {status_icon} `{cid}` — {name}",
                f"- **耗时与吞吐**：`{elapsed_ms / 1000:.1f}s`（{speed_info}）",
                f"- **设计意图**：{case.get('note', '')}",
                f"- **自动断言**：",
                *[f"  - {'✅' if ok else '❌'} {msg}" for ok, msg in checks],
                f"",
                f"**输入原文：**",
                f"```text",
                raw_text,
                f"```",
                f"**模型拆解结果：**",
                f"```json",
                json.dumps(compact_out, ensure_ascii=False, indent=2),
                f"```",
                f"**人工反馈（好不好 / 哪里需要调 Prompt）：** _（待填写）_",
                f"",
            ]
        )

    summary_line = f"总计：{passed_cases}/{len(cases)} 通过 | 总耗时 {total_ms / 1000:.1f}s"
    report_lines.insert(4, f"- **评测汇总**：**{summary_line}**")
    REPORT_PATH.write_text("\n".join(report_lines), encoding="utf-8")

    print("=" * 60)
    print(summary_line)
    print(f"完整可读报告已生成：{REPORT_PATH}")
    print("=" * 60)
    return 0 if passed_cases == len(cases) else 1


def main() -> None:
    parser = argparse.ArgumentParser(description="MyNote Prompt 单元测试与回归评测")
    parser.add_argument("--model", default=AI_CONFIG["model"], help="Ollama 模型名（默认 qwen3.5:4b）")
    parser.add_argument("--case", default="", help="只运行包含该子串的用例 ID")
    parser.add_argument("--mock", action="store_true", help="离线自检评测脚本（不请求 Ollama）")
    args = parser.parse_args()
    code = asyncio.run(run_all(args.model, args.case, args.mock))
    sys.exit(code)


if __name__ == "__main__":
    main()
