#!/usr/bin/env node
// 合并闸：product 上的 Test 红了，就不让 PR 自动合进来，修好（变绿）再放开。
// 公开仓库的 report-status.yml 每次 Test 开始、结束都调它一次：看公开 main（= 私有 product）上最近一次跑完的 Test，
// 给每个公开 pr/<n> 分支对应的私有 PR 头提交打 commit status「合并闸」（success = 放行，failure = 关着）。
// product 的 ruleset 把「合并闸」设成必需检查以后，auto-merge 在闸关着时就停着，变绿后自己接着合。
// 思路照 jenny 的 dev-flow（ACanvasHERE/dodoer 的 scripts/dev-flow/checks.md「主分支本身检查不过」），
// 规则见 COWORK.md「合并：auto-merge 和 product 的 ruleset」。修红的那个 PR 自己也过不了闸：`gh pr merge <编号> --merge --admin`。
//
// 顺手对账（2026-12-09）：report-status.yml 把「公开 CI / <workflow>」写回私有提交那一步重试 3 次还不成时，私有 PR 上那一格
// 就一直停在 pending。这里反正要读每个 PR 头提交的 status，看到停在 pending、而它指的那次公开运行已经跑完超过 15 分钟的，
// 按实际结果补写。只补 pr/<n> 分支还在的 PR；补写出错只打 warning，不影响合并闸，下次 Test 开始或结束时再补。
//
//   用法：node scripts/ci/merge-gate.mjs
//   环境：PUBLIC_REPO（公开仓库，默认 Tinghecui/dodoer-releases）、GH_TOKEN（能读公开仓库的 Actions 和分支），
//        SOURCE_REPO（默认 Tinghecui/cowork-codeg）、SOURCE_TOKEN（对私有仓库有 Commit statuses 读写）
import { execFileSync } from "node:child_process"
import { fileURLToPath } from "node:url"

export const CONTEXT = "合并闸"

/** 提交说明里的 `source: cowork-codeg@<40 位 sha>`（最后一个） */
export function sourceSha(message) {
  const all = [
    ...(message ?? "").matchAll(/^source: cowork-codeg@([0-9a-f]{40})$/gm),
  ]
  return all.length > 0 ? all[all.length - 1][1] : null
}

/**
 * product 现在是红是绿：公开 main 上最近一次跑完、结论是 success 或 failure 的 Test（API 按新到旧排）。
 * 还在跑的、被取消的不算（自动重跑那次在跑时，看的是它前面那次）。都没有就是 null，不动闸。
 */
export function productState(runs) {
  const run = (runs ?? []).find(
    (r) =>
      r.status === "completed" &&
      (r.conclusion === "success" || r.conclusion === "failure")
  )
  if (!run) return null
  const sha = sourceSha(run.head_commit?.message) ?? run.head_sha
  return { green: run.conclusion === "success", sha, url: run.html_url }
}

/** gh --jq 的输出转回 JSON：jq 出 null 时 gh 打的是空行，不是 `null` */
export function parseJq(text) {
  const t = (text ?? "").trim()
  return t === "" ? null : JSON.parse(t)
}

/** 要打的 status（描述最多 140 个字符） */
export function gateStatus(state) {
  const short = state.sha.slice(0, 7)
  return {
    state: state.green ? "success" : "failure",
    target_url: state.url,
    context: CONTEXT,
    description: state.green
      ? `product 是绿的（${short}）`
      : `product 上 Test 红了（${short}），修好前不自动合；修红的 PR 用 --admin 合`,
  }
}

/** 已经是这个状态就不再打（同一个提交同一个 context 最多 1000 条 status） */
export function sameStatus(current, want) {
  return (
    current?.state === want.state &&
    current?.description === want.description &&
    current?.target_url === want.target_url
  )
}

export const CI_PREFIX = "公开 CI / "
/** 跑完多久还停在 pending 才补写：留给 report-status 自己写（含它的重试和偶发失败自动重跑） */
export const RECONCILE_AFTER_MS = 15 * 60_000

/** status 的 target_url 指的公开运行号；不是这个公开仓库的运行就是 null */
export function runIdFromUrl(url, pub) {
  const m =
    /^https:\/\/github\.com\/([^/]+\/[^/]+)\/actions\/runs\/(\d+)(?:\/|$)/.exec(
      url ?? ""
    )
  return m && m[1] === pub ? m[2] : null
}

/**
 * 一个提交上停在 pending 的「公开 CI / …」：每个 context 只看最新的一条（API 按新到旧排），
 * 返回 [{ context, runId }]。
 */
export function pendingCi(statuses, pub) {
  const seen = new Set()
  const out = []
  for (const s of statuses ?? []) {
    if (seen.has(s.context)) continue
    seen.add(s.context)
    if (!s.context?.startsWith(CI_PREFIX) || s.state !== "pending") continue
    const runId = runIdFromUrl(s.target_url, pub)
    if (runId) out.push({ context: s.context, runId })
  }
  return out
}

/**
 * 那次公开运行跑完了、该补写成什么；不该补就是 null：还没跑完（含自动重跑后又回到排队）、刚跑完不到 15 分钟、
 * 不是这个 workflow 或不是这个私有提交的运行。结论怎么对到 state 和 report-status.yml 一样。
 */
export function reconcileStatus(pending, head, run, now) {
  if (run?.status !== "completed" || !run.conclusion) return null
  if (`${CI_PREFIX}${run.name}` !== pending.context) return null
  if (sourceSha(run.head_commit?.message) !== head) return null
  const done = Date.parse(run.updated_at)
  if (!(now - done >= RECONCILE_AFTER_MS)) return null
  const c = run.conclusion
  const state = ["success", "skipped", "neutral"].includes(c)
    ? "success"
    : c === "cancelled"
      ? "error"
      : "failure"
  const again = run.run_attempt > 1 ? `，第 ${run.run_attempt} 次` : ""
  return {
    state,
    target_url: run.html_url,
    context: pending.context,
    description: `${c}（${run.head_branch}${again}，对账补写）`.slice(0, 140),
  }
}

function gh(token, args, input) {
  return execFileSync("gh", args, {
    encoding: "utf8",
    input,
    env: { ...process.env, GH_TOKEN: token },
    maxBuffer: 64 * 1024 * 1024,
  })
}

function main() {
  const pub = process.env.PUBLIC_REPO || "Tinghecui/dodoer-releases"
  const src = process.env.SOURCE_REPO || "Tinghecui/cowork-codeg"
  const pubToken = process.env.GH_TOKEN
  const srcToken = process.env.SOURCE_TOKEN
  if (!srcToken) {
    console.log("::warning::没有 SOURCE_TOKEN，合并闸不打")
    return
  }
  const runs = JSON.parse(
    gh(pubToken, [
      "api",
      `repos/${pub}/actions/workflows/test.yml/runs?branch=main&event=push&status=completed&per_page=20`,
      "--jq",
      ".workflow_runs",
    ])
  )
  const state = productState(runs)
  // 没有跑完的 Test 时不动合并闸，对账照做
  const want = state ? gateStatus(state) : null
  console.log(
    state
      ? `product ${state.green ? "绿" : "红"}（${state.sha.slice(0, 12)}，${state.url}）`
      : "公开 main 上没有跑完的 Test，不动合并闸"
  )
  const refs = JSON.parse(
    gh(pubToken, [
      "api",
      `repos/${pub}/git/matching-refs/heads/pr/`,
      "--jq",
      "[.[] | {ref, sha: .object.sha}]",
    ])
  )
  for (const { ref, sha } of refs) {
    const message = gh(pubToken, [
      "api",
      `repos/${pub}/git/commits/${sha}`,
      "--jq",
      ".message",
    ])
    const head = sourceSha(message)
    if (!head) {
      console.log(`${ref}：提交说明里没有 source sha，跳过`)
      continue
    }
    const statuses = JSON.parse(
      gh(srcToken, [
        "api",
        `repos/${src}/commits/${head}/statuses?per_page=100`,
        "--jq",
        "[.[] | {context, state, description, target_url}]",
      ])
    )
    reconcile(pub, src, pubToken, srcToken, ref, head, statuses)
    if (!want) continue
    const current = statuses.find((s) => s.context === CONTEXT)
    if (sameStatus(current, want)) {
      console.log(`${ref} → ${head.slice(0, 12)}：已经是 ${want.state}`)
      continue
    }
    gh(
      srcToken,
      ["api", "-X", "POST", `repos/${src}/statuses/${head}`, "--input", "-"],
      JSON.stringify(want)
    )
    console.log(`${ref} → ${head.slice(0, 12)}：合并闸 ${want.state}`)
  }
}

/** 停在 pending 的「公开 CI / …」按公开运行的实际结果补写；出错只打 warning，合并闸照打 */
function reconcile(pub, src, pubToken, srcToken, ref, head, statuses) {
  for (const pending of pendingCi(statuses, pub)) {
    try {
      const run = JSON.parse(
        gh(pubToken, [
          "api",
          `repos/${pub}/actions/runs/${pending.runId}`,
          "--jq",
          "{name, status, conclusion, updated_at, run_attempt, head_branch, html_url, head_commit: {message: .head_commit.message}}",
        ])
      )
      const fix = reconcileStatus(pending, head, run, Date.now())
      if (!fix) continue
      gh(
        srcToken,
        ["api", "-X", "POST", `repos/${src}/statuses/${head}`, "--input", "-"],
        JSON.stringify(fix)
      )
      console.log(
        `::notice title=补写了停在 pending 的状态::${ref} → ${head.slice(0, 12)}：${pending.context} → ${fix.state}（公开运行 ${pending.runId} 早跑完了，当时没写回来）`
      )
    } catch (e) {
      console.log(
        `::warning::${ref} → ${head.slice(0, 12)}：${pending.context} 对账没做成（${String(e.message).slice(0, 200)}），下次再补`
      )
    }
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) main()
