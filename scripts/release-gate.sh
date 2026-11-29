#!/bin/bash
# 稳定版晋级的测试闸门（.cowork/journal/2026-11-29-release-gate.md）：promote-stable.sh 在看 Sentry 之前先过这一道。
# 只看结果固定的两样，AI 测试员（LLM）的判断不算：
#   (a) AI QA 的 P0 固定脚本（.cowork/ai-qa/p0/，每轮开头的 Playwright）：台账（私有仓库分支 ai-qa/memory 的 ledger.json）runs 里
#       最近一次「测的提交包含这一版」的真 Cowork 轮次（env cowork），P0 没过的是 0 条、走通的不少于 P0_MIN_PASSED 条
#   (b) desktop-e2e（公开仓库的 desktop-e2e.yml）：main 上（每晚、手动跑 main）最近一次「测的提交包含这一版」的运行，结论是 success
# 「最近一次」：按时间最新的那次说了算，更早的过了也不算（后来那次红了，多半这一版里也有那个问题，或者测试坏了，先停下来看）。
# 取消的 desktop-e2e 运行不算数，往前找。拿不到结果（还没有覆盖这一版的轮次、台账读不到、那一轮没跑出 P0 结果）一律当作没过。
#
# 「这一版」= 公开仓库 tag v1.Y.Z 的提交；它对应的私有提交取提交说明最后的 source: cowork-codeg@<sha>（public-sync.sh 写的）。
# 台账里每轮的 version 是 git describe（cowork-codeg-v0.6.0-1715-g0e24c4156），sha 取 -g 后面那段；PR 验收测的合并提交不在
# 默认分支上，不算。包含关系用 GitHub 的 compare（base...head 是 ahead 或 identical = base 是 head 的祖先或就是它）。
#
# 两种用法：
#   source 进来（promote-stable.sh）：调 qa_gate <1.Y.Z>，没过返回 1，原因在 $qa_reason；过了 $qa_note 是一句说明
#   直接跑（本机看某一版过不过）：GH_TOKEN=… [PRIVATE_TOKEN=…] bash scripts/release-gate.sh 1.6.215
# 环境：GH_TOKEN 读公开仓库（Release、Actions 运行）；PRIVATE_TOKEN 读私有仓库（台账、提交），没给就用 GH_TOKEN
#   P0_MIN_PASSED（默认 17：2026-11-29 时 P0 固定脚本有 17 条故事；加了故事不用改，删了故事要跟着改小）

GATE_PUBLIC_REPO=${GATE_PUBLIC_REPO:-${GITHUB_REPOSITORY:-Tinghecui/dodoer-releases}}
GATE_SOURCE_REPO=${GATE_SOURCE_REPO:-Tinghecui/cowork-codeg}
P0_MIN_PASSED=${P0_MIN_PASSED:-17}
GATE_DIR=${GATE_DIR:-$(mktemp -d)}
qa_reason=""
qa_note=""

pgh() { GH_TOKEN="${PRIVATE_TOKEN:-${GH_TOKEN:-}}" gh "$@"; }

# base 是不是 head 的祖先（或就是它）。gh_fn 是 gh 或 pgh
contains() {
  local gh_fn=$1 repo=$2 base=$3 head=$4 st key="cmp-$2-$3-$4"
  key="$GATE_DIR/${key//\//_}"
  if [ ! -f "$key" ]; then
    st=$("$gh_fn" api "repos/$repo/compare/$base...$head?per_page=1" --jq .status 2>/dev/null) || st=error
    echo "$st" > "$key"
  fi
  st=$(cat "$key")
  [ "$st" = ahead ] || [ "$st" = identical ]
}

# 公开仓库的提交 → 私有仓库的提交（提交说明最后的 source: cowork-codeg@<sha>）
source_of() {
  gh api "repos/$GATE_PUBLIC_REPO/commits/$1" --jq .commit.message 2>/dev/null \
    | sed -nE 's/^source: cowork-codeg@([0-9a-f]{40})$/\1/p' | tail -1
}

# 台账里一轮的 version → 私有仓库的提交 sha；认不出输出空
sha_of_version() {
  local v=$1 s
  case "$v" in
    *-g[0-9a-f]*) s=${v##*-g} ;;
    dev-*) s=${v#dev-} ;;
    cowork-codeg-v*)
      s=$(pgh api "repos/$GATE_SOURCE_REPO/commits/$v" --jq .sha 2>/dev/null) \
        || s=$(source_of "$(gh api "repos/$GATE_PUBLIC_REPO/commits/$v" --jq .sha 2>/dev/null)") || s="" ;;
    *) s="" ;;
  esac
  [[ "$s" =~ ^[0-9a-f]{7,40}$ ]] && echo "$s"
}

load_ledger() {
  [ -f "$GATE_DIR/ledger.tsv" ] && return 0
  [ -f "$GATE_DIR/ledger.failed" ] && return 1
  # 每轮一行：日期、version、P0 走通、P0 没过（没跑出 P0 结果的两格是 -）；新的在前
  if pgh api -H "Accept: application/vnd.github.raw" "repos/$GATE_SOURCE_REPO/contents/.cowork/ai-qa/memory/ledger.json?ref=ai-qa/memory" > "$GATE_DIR/ledger.json" 2>/dev/null \
    && jq -r '.runs[] | select(.env == "cowork") | [.date, .version, (.scripted.passed // "-"), (.scripted.failed // "-")] | @tsv' "$GATE_DIR/ledger.json" > "$GATE_DIR/ledger.tsv" 2>/dev/null \
    && GATE_DEFAULT_BRANCH=$(pgh api "repos/$GATE_SOURCE_REPO" --jq .default_branch 2>/dev/null) && [ -n "$GATE_DEFAULT_BRANCH" ]; then
    echo "$GATE_DEFAULT_BRANCH" > "$GATE_DIR/default-branch"
    return 0
  fi
  rm -f "$GATE_DIR/ledger.tsv"; : > "$GATE_DIR/ledger.failed"; return 1
}

# (a) P0 固定脚本。$1 是这一版的私有提交
p0_check() {
  local src=$1 date version passed failed sha branch
  load_ledger || { qa_reason="读不到 AI QA 台账（$GATE_SOURCE_REPO 分支 ai-qa/memory 的 ledger.json；令牌是 environment ai-qa 的 AIQA_PRIVATE_TOKEN）"; return 1; }
  branch=$(cat "$GATE_DIR/default-branch")
  while IFS=$'\t' read -r date version passed failed; do
    sha=$(sha_of_version "$version") || continue
    [ -n "$sha" ] || continue
    contains pgh "$GATE_SOURCE_REPO" "$sha" "$branch" || continue # 不在默认分支上（PR 验收测的合并提交）
    if ! contains pgh "$GATE_SOURCE_REPO" "$src" "$sha"; then
      # 新的在前：默认分支上这一轮已经不包含这一版，再早的更不包含
      qa_reason="还没有覆盖它的 AI QA 轮次（台账里默认分支上最新的一轮是 $date 的 $version，比它早）"; return 1
    fi
    local at="AI QA 最近一次覆盖它的轮次（$date，$version）"
    if [ "$passed" = - ]; then qa_reason="${at}没有 P0 固定脚本的结果（没跑，或者没跑出结果）"; return 1; fi
    if [ "$failed" != 0 ]; then qa_reason="${at}P0 固定脚本没过 $failed 条"; return 1; fi
    if [ "$passed" -lt "$P0_MIN_PASSED" ]; then qa_reason="${at}P0 固定脚本只走通 $passed 条，少于 $P0_MIN_PASSED 条（没跑完，或者一条都没过被当成脚本坏了）"; return 1; fi
    qa_note="P0 固定脚本：$date 的 $version 走通 $passed 条、没过 0 条"
    return 0
  done < "$GATE_DIR/ledger.tsv"
  qa_reason="台账里没有覆盖它、又在默认分支上的 AI QA 轮次"; return 1
}

# (b) desktop-e2e。$1 是这一版的公开提交
e2e_check() {
  local pub=$1 id sha conclusion created
  if [ ! -f "$GATE_DIR/e2e.tsv" ]; then
    gh api "repos/$GATE_PUBLIC_REPO/actions/workflows/desktop-e2e.yml/runs?branch=main&status=completed&per_page=50" \
      --jq '.workflow_runs[] | select(.event != "push") | [.id, .head_sha, .conclusion, .created_at] | @tsv' > "$GATE_DIR/e2e.tsv" 2>/dev/null \
      || { rm -f "$GATE_DIR/e2e.tsv"; qa_reason="查不到 desktop-e2e 的运行记录"; return 1; }
  fi
  while IFS=$'\t' read -r id sha conclusion created; do
    case "$conclusion" in cancelled | skipped) continue ;; esac
    if ! contains gh "$GATE_PUBLIC_REPO" "$pub" "$sha"; then
      qa_reason="还没有覆盖它的 desktop-e2e 运行（main 上最新的一次是 ${created%T*} 的 run $id，比它早）"; return 1
    fi
    if [ "$conclusion" != success ]; then
      qa_reason="desktop-e2e 最近一次覆盖它的运行（${created%T*}，run $id）结论是 $conclusion"; return 1
    fi
    qa_note="${qa_note:+$qa_note；}desktop-e2e：${created%T*} 的 run $id 通过"
    return 0
  done < "$GATE_DIR/e2e.tsv"
  qa_reason="main 上没有覆盖它的 desktop-e2e 运行"; return 1
}

# 一版桌面包 1.Y.Z 过不过测试闸门
qa_gate() {
  local v=$1 pub src
  qa_reason=""; qa_note=""
  pub=$(gh api "repos/$GATE_PUBLIC_REPO/commits/v$v" --jq .sha 2>/dev/null) || pub=""
  [ -n "$pub" ] || { qa_reason="查不到 v$v 的提交"; return 1; }
  src=$(source_of "$pub")
  [ -n "$src" ] || { qa_reason="v$v 的提交说明里没有 source: cowork-codeg@<sha>，对不上私有仓库的提交"; return 1; }
  p0_check "$src" || return 1
  e2e_check "$pub" || return 1
}

if [ "${BASH_SOURCE[0]}" = "$0" ]; then
  set -uo pipefail
  [ -n "${1:-}" ] || { echo "用法：bash scripts/release-gate.sh 1.Y.Z" >&2; exit 2; }
  trap 'rm -rf "$GATE_DIR"' EXIT
  if qa_gate "${1#v}"; then echo "过：$qa_note"; else echo "没过：$qa_reason"; exit 1; fi
fi
