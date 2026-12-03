#!/usr/bin/env node
// Playwright 的 JSON 报告 → 一张 Markdown 表（每条用例过没过、用时），给 e2e-pr.yml 打进公开日志和步骤摘要。
// 只写用例标题和结果：错误信息、截图、trace 不进公开日志，在产物里（e2e-pr-artifacts.yml 搬到私有仓库）。
// 用法：node e2e/summary.mjs <report.json>；有没过的退出码 1
import { readFileSync } from "node:fs"

const file = process.argv[2]
let report
try {
  report = JSON.parse(readFileSync(file, "utf8"))
} catch {
  console.log("没有报告（Playwright 没跑起来，看产物里的 run.txt）")
  process.exit(1)
}
const rows = []
const walk = (s) => {
  for (const sp of s.specs || []) {
    const results = sp.tests?.[0]?.results || []
    const sts = results.map((r) => r.status)
    const st = !sts.length
      ? "skipped"
      : sts.at(-1) === "passed"
        ? sts.some((x) => x !== "passed")
          ? "flaky"
          : "passed"
        : sts.every((x) => x === "skipped")
          ? "skipped"
          : "failed"
    rows.push({
      title: sp.title,
      st,
      s: Math.round(results.reduce((n, r) => n + (r.duration || 0), 0) / 1000),
    })
  }
  for (const c of s.suites || []) walk(c)
}
for (const s of report.suites || []) walk(s)
const icon = { passed: "✅", flaky: "⚠️ 重跑才过", failed: "❌", skipped: "⏭️" }
const n = (k) => rows.filter((r) => r.st === k).length
console.log(
  `### 网页 e2e 快测（@pr）\n\n走通 ${n("passed") + n("flaky")}（重跑才过 ${n("flaky")}）、没过 ${n("failed")}、跳过 ${n("skipped")}\n`
)
console.log("| 用例 | 结果 | 用时 |\n|---|---|---|")
for (const r of rows)
  console.log(
    `| ${r.title.replace(/\|/g, "\\|")} | ${icon[r.st]} | ${r.s} 秒 |`
  )
process.exit(n("failed") ? 1 : 0)
