// node --test scripts/ci/*.test.mjs 跑（公开 CI 的 Workflow lint 那一格）
import assert from "node:assert/strict"
import { test } from "node:test"
import {
  RECONCILE_AFTER_MS,
  gateStatus,
  parseJq,
  pendingCi,
  productState,
  reconcileStatus,
  runIdFromUrl,
  sameStatus,
  sourceSha,
} from "./merge-gate.mjs"

const A = "a".repeat(40)
const B = "b".repeat(40)
const run = (conclusion, sha, status = "completed") => ({
  status,
  conclusion,
  head_sha: "f".repeat(40),
  html_url: `https://example.test/runs/${sha[0]}`,
  head_commit: {
    message: `subject\n\n- x（#1）\n\nsource: cowork-codeg@${sha}`,
  },
})

test("source sha 取最后一行那个", () => {
  assert.equal(sourceSha(`x\n\nsource: cowork-codeg@${A}`), A)
  assert.equal(
    sourceSha(`x\nsource: cowork-codeg@${A}\nsource: cowork-codeg@${B}`),
    B
  )
  assert.equal(sourceSha("no sha here"), null)
  assert.equal(sourceSha(`x source: cowork-codeg@${A} y`), null)
})

test("product 的状态看最近一次跑完的 success / failure", () => {
  assert.deepEqual(productState([run("failure", A), run("success", B)]), {
    green: false,
    sha: A,
    url: "https://example.test/runs/a",
  })
  // 被取消的、还在跑的（自动重跑那次）跳过，看它前面那次
  assert.equal(productState([run("cancelled", A), run("success", B)]).sha, B)
  assert.equal(
    productState([run(null, A, "in_progress"), run("success", B)]).green,
    true
  )
  assert.equal(productState([run("cancelled", A)]), null)
  assert.equal(productState([]), null)
})

test("status：红了关闸，描述不超过 140 字", () => {
  const red = gateStatus({ green: false, sha: A, url: "u" })
  assert.equal(red.state, "failure")
  assert.equal(red.context, "合并闸")
  assert.ok(red.description.length <= 140)
  assert.match(red.description, /aaaaaaa/)
  assert.equal(gateStatus({ green: true, sha: B, url: "u" }).state, "success")
})

test("一样就不重复打", () => {
  const want = gateStatus({ green: true, sha: B, url: "u" })
  assert.equal(sameStatus({ ...want, id: 1 }, want), true)
  assert.equal(sameStatus({ ...want, state: "failure" }, want), false)
  assert.equal(sameStatus(null, want), false)
})

test("gh --jq 出 null 时是空行", () => {
  assert.equal(parseJq("\n"), null)
  assert.equal(parseJq(""), null)
  assert.equal(parseJq(undefined), null)
  assert.deepEqual(parseJq('{"state":"success"}\n'), { state: "success" })
})

const PUB = "acme/mirror"
const runUrl = (id) => `https://github.com/${PUB}/actions/runs/${id}`
const st = (context, state, id) => ({
  context,
  state,
  description: "x",
  target_url: id ? runUrl(id) : null,
})

test("运行号只认这个公开仓库的 Actions 链接", () => {
  assert.equal(runIdFromUrl(runUrl(42), PUB), "42")
  assert.equal(runIdFromUrl(`${runUrl(42)}/attempts/2`, PUB), "42")
  assert.equal(runIdFromUrl(`${runUrl(42)}/job/7`, PUB), "42")
  assert.equal(runIdFromUrl(runUrl(42), "acme/other"), null)
  assert.equal(runIdFromUrl(`${runUrl(42)}x`, PUB), null)
  assert.equal(runIdFromUrl("https://example.test/actions/runs/42", PUB), null)
  assert.equal(runIdFromUrl(null, PUB), null)
})

test("停在 pending 的只看每个 context 最新的一条", () => {
  const list = [
    st("公开 CI / e2e-pr", "pending", 3),
    st("公开 CI / Test", "success", 2),
    // 更早的 pending 已经被上面那条 success 盖掉了
    st("公开 CI / Test", "pending", 2),
    st("合并闸", "pending", 9),
    st("别的检查", "pending", 8),
    st("公开 CI / desktop-e2e", "pending", null),
  ]
  assert.deepEqual(pendingCi(list, PUB), [
    { context: "公开 CI / e2e-pr", runId: "3" },
  ])
  assert.deepEqual(pendingCi([], PUB), [])
  assert.deepEqual(pendingCi(null, PUB), [])
})

test("对账：跑完超过 15 分钟才按实际结果补写", () => {
  const now = Date.parse("2026-12-09T05:00:00Z")
  const pending = { context: "公开 CI / e2e-pr", runId: "3" }
  const done = (conclusion, extra = {}) => ({
    name: "e2e-pr",
    status: "completed",
    conclusion,
    updated_at: new Date(now - RECONCILE_AFTER_MS).toISOString(),
    run_attempt: 1,
    head_branch: "pr/12",
    html_url: runUrl(3),
    head_commit: { message: `x\n\nsource: cowork-codeg@${A}` },
    ...extra,
  })
  assert.deepEqual(reconcileStatus(pending, A, done("success"), now), {
    state: "success",
    target_url: runUrl(3),
    context: "公开 CI / e2e-pr",
    description: "success（pr/12，对账补写）",
  })
  assert.equal(
    reconcileStatus(pending, A, done("skipped"), now).state,
    "success"
  )
  assert.equal(
    reconcileStatus(pending, A, done("failure"), now).state,
    "failure"
  )
  assert.equal(
    reconcileStatus(pending, A, done("timed_out"), now).state,
    "failure"
  )
  assert.equal(
    reconcileStatus(pending, A, done("cancelled"), now).state,
    "error"
  )
  const again = reconcileStatus(
    pending,
    A,
    done("failure", { run_attempt: 2, head_branch: "b".repeat(200) }),
    now
  )
  assert.match(again.description, /^failure（/)
  assert.ok(again.description.length <= 140)
  assert.match(
    reconcileStatus(pending, A, done("failure", { run_attempt: 2 }), now)
      .description,
    /第 2 次/
  )

  // 还在跑、自动重跑后回到排队：不动
  assert.equal(
    reconcileStatus(pending, A, done(null, { status: "in_progress" }), now),
    null
  )
  assert.equal(
    reconcileStatus(pending, A, done(null, { status: "queued" }), now),
    null
  )
  // 刚跑完：report-status 可能还没轮到写
  assert.equal(
    reconcileStatus(
      pending,
      A,
      done("failure", {
        updated_at: new Date(now - RECONCILE_AFTER_MS + 1000).toISOString(),
      }),
      now
    ),
    null
  )
  assert.equal(
    reconcileStatus(pending, A, done("success", { updated_at: "?" }), now),
    null
  )
  // 不是这个 workflow、不是这个私有提交的运行：不动
  assert.equal(
    reconcileStatus(pending, A, done("success", { name: "Test" }), now),
    null
  )
  assert.equal(reconcileStatus(pending, B, done("success"), now), null)
  assert.equal(reconcileStatus(pending, A, null, now), null)
})
