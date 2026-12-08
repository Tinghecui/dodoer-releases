#!/bin/bash
# 在公开仓库 Tinghecui/dodoer-releases 的机器上跑私有仓库 Tinghecui/cowork 的测试或打包（cowork-test.yml、cowork-bundle.yml 调）。
# 设计见 cowork 仓库 .cowork/journal/2026-11-22-cowork-ci-public-runners.md。
#
# 公开仓库的日志谁都能看，所以：
# - 克隆、测试、打包的全部输出进 $W/out/<步骤>.log；公开日志（fd 3）里只有 COWORK-BEGIN、每个阶段一行不带名字的进度、COWORK-END rc=<n>。
#   跑 cowork 代码的命令拿不到 fd 3。ai-qa-seal.yml 在运行结束后按这个格式逐行核对（cowork-codeg 的 .cowork/ai-qa/seal-check.sh）。
# - 这个脚本在公开仓库里（cowork-codeg 同步过来），不用 cowork 自己的：PR 改不了封口。
# - 这一步只有只读令牌。日志由后面的 report.sh 传到 cowork 的 Release「ci-logs」，结果打成 commit status。
#
# 用法：sealed.sh <unit|linux|bundle>
# 环境：W（工作目录）、SHA（要测的提交，40 位）、PR（可选：按 SHA 取不到时退回 refs/pull/<PR>/merge）、
#       COWORK_TOKEN（只读：cowork；打包时还能读 cowork-runtime 的 Release）、VERSION（bundle）、
#       TOOLS_SHA（可选，bundle：被测的老提交里还没有 deploy/ci/bundle.sh 时，用这个提交里的那份，发版预演用）、
#       REPO_NAME（可选，默认 cowork：克隆 Tinghecui 下的哪个仓库，只认 cowork、cowork-codeg）、
#       SUBDIR（可选，默认空：克隆后进这个子目录再跑，只认 control。2026-12-01 控制面并进 cowork-codeg 的 control/ 以后用；
#       这时只取那一个提交，不拉历史。bundle 也认（2026-12-08，并仓库第 4 步）：打包脚本用 git archive HEAD 和仓库顶层，
#       所以克隆后把 SUBDIR 那棵树单独做成一个没有父提交的提交、检出它，再在顶层照常打，打包脚本不用改，包的顶层也不多一层目录）
set -uo pipefail

MODE=${1:-}
case "$MODE" in unit | linux | bundle) ;; *) echo "用法：sealed.sh <unit|linux|bundle>"; exit 2 ;; esac
: "${W:?}" "${SHA:?}"
REPO_NAME=${REPO_NAME:-cowork}
SUBDIR=${SUBDIR:-}
case "$REPO_NAME" in cowork | cowork-codeg) ;; *) echo "REPO_NAME 只认 cowork、cowork-codeg"; exit 2 ;; esac
case "$SUBDIR" in "" | control) ;; *) echo "SUBDIR 只认空或 control"; exit 2 ;; esac
# 这两个只给本脚本用，不传给被测的代码（它的环境和原来一样）
export -n REPO_NAME SUBDIR
mkdir -p "$W/out" "$W/st"
rm -f "$W/st/rc-$MODE"

exec 3>&1
exec > "$W/out/$MODE.log" 2>&1
pub() { echo "$*" >&3; }
pub "COWORK-BEGIN"

# 这次跑出来的进程都带这个标记（环境变量会继承），收尾时按它清掉残留，后面传日志、打 status 的那一步才换写令牌
COWORK_CI_MARK=$(od -An -N12 -tx1 /dev/urandom | tr -d ' \n')
export COWORK_CI_MARK

n=0
# stage <名字> <命令…>：名字只进私有的日志，公开日志里是「[序号] 时间 完成/失败（退出码），用时」（seal-check.sh 认的格式）
stage() {
  n=$((n + 1))
  local name=$1 t0=$SECONDS rc d now
  shift
  echo "=== [$n] $name（$(date -u +%FT%TZ)）"
  "$@" 3>&-
  rc=$?
  d=$((SECONDS - t0)); now=$(date -u +%H:%M:%S)
  if ((rc == 0)); then
    pub "[$n] $now 完成，$((d / 60)) 分 $((d % 60)) 秒"
  else
    echo "=== [$n] $name 失败（退出码 $rc）"
    pub "[$n] $now 失败（退出码 $rc），$((d / 60)) 分 $((d % 60)) 秒"
  fi
  return $rc
}

auth() { printf 'AUTHORIZATION: basic %s' "$(printf 'x-access-token:%s' "$COWORK_TOKEN" | base64 -w0)"; }
URL=https://github.com/Tinghecui/$REPO_NAME.git
# 进子目录跑的那个仓库很大：只取要测的那一个提交
DEPTH=""
[[ -z "$SUBDIR" ]] || DEPTH=--depth=1

clone() {
  rm -rf "$W/src" && git init -q "$W/src" && cd "$W/src" || return 1
  # 令牌走请求头，不进 URL、不进 .git/config（git 报错时会把 URL 打出来）
  # shellcheck disable=SC2086 # DEPTH 是空或一个参数，故意不加引号
  if ! git -c http.extraHeader="$(auth)" fetch -q $DEPTH "$URL" "$SHA"; then
    [[ "${PR:-}" =~ ^[0-9]+$ ]] || return 1
    echo "按 SHA 取不到（PR 又推了新提交？），改取 refs/pull/$PR/merge"
    # shellcheck disable=SC2086
    git -c http.extraHeader="$(auth)" fetch -q $DEPTH "$URL" "refs/pull/$PR/merge" || return 1
  fi
  git checkout -q --detach FETCH_HEAD || return 1
  echo "被测：$(git rev-parse HEAD)（要的是 $SHA）"
  if [[ "$MODE" == bundle && -n "$SUBDIR" ]]; then isolate || return 1; fi
  if [[ "$MODE" == bundle && ! -f deploy/ci/bundle.sh && -n "${TOOLS_SHA:-}" ]]; then
    git -c http.extraHeader="$(auth)" fetch -q "$URL" "$TOOLS_SHA" && git show FETCH_HEAD:deploy/ci/bundle.sh > "$W/st/bundle.sh" || return 1
    echo "deploy/ci/bundle.sh 用 ${TOOLS_SHA::9} 的"
  fi
}

# 打包用：把 SUBDIR 那棵树做成一个独立的提交（没有父提交），检出它。之后仓库顶层就是 SUBDIR 的内容，
# deploy/ci/bundle.sh、build-bundle.sh（git rev-parse --show-toplevel、git archive HEAD、git status）和在 cowork 仓库里跑时一样。
# 提交时间用被打包那个提交的（git archive 拿它当包里文件的时间），作者写死：同一个来源提交每次做出来的是同一个提交号（进 manifest.json）
isolate() {
  local src tree when c
  src=$(git rev-parse HEAD) || return 1
  tree=$(git rev-parse --verify -q "HEAD:$SUBDIR") || { echo "被测的提交里没有 $SUBDIR/"; return 1; }
  when=$(git log -1 --format=%cI HEAD) || return 1
  c=$(GIT_AUTHOR_NAME=cowork-ci GIT_AUTHOR_EMAIL=cowork-ci@users.noreply.github.com GIT_AUTHOR_DATE="$when" \
    GIT_COMMITTER_NAME=cowork-ci GIT_COMMITTER_EMAIL=cowork-ci@users.noreply.github.com GIT_COMMITTER_DATE="$when" \
    git commit-tree "$tree" -m "$SUBDIR/ of Tinghecui/$REPO_NAME@$src") || return 1
  git checkout -q --detach "$c" || return 1
  [[ -z "$(git status --porcelain)" ]] || { echo "检出 $SUBDIR/ 的树以后工作区不干净"; git status --porcelain | head -20; return 1; }
  echo "打包用的提交：$c（$SUBDIR/ 的树 $tree，来源 $REPO_NAME@$src）"
  echo "$REPO_NAME@$src $SUBDIR $c" > "$W/st/source"
  # 已经在顶层了，后面不用再进子目录
  SUBDIR=""
}

unit() {
  # tests/core/codeg-unit-stop.test.ts 要 systemd 用户实例（同 cowork 的 test.yml）；起不来那一条自己跳过
  if sudo -n loginctl enable-linger "$(id -un)"; then
    for _ in $(seq 40); do [ -S "/run/user/$(id -u)/bus" ] && break; sleep 0.25; done
  fi
  npm test
}

linux() { npm run test:container; }

bundle() {
  local s=deploy/ci/bundle.sh
  [[ -f $s ]] || s=$W/st/bundle.sh
  [[ -f $s ]] || { echo "被测的提交里没有 deploy/ci/bundle.sh"; return 1; }
  GH_TOKEN="$COWORK_TOKEN" bash "$s" all --out "$W/dist" --version "${VERSION:?}" || return 1
  # Release 的说明：CHANGELOG.md 里这个版本的那一节（同 cowork 的 release.yml 的 publish），没有就空着，发的时候兜底
  awk -v h="## $VERSION（" 'index($0, h) == 1 { on = 1; next } on && /^## / { exit } on' CHANGELOG.md | sed -e '/./,$!d' > "$W/st/notes.md"
}

# 收尾：docker 容器、带标记的残留进程（测试起的后台进程）
cleanup() {
  docker ps -aq 2>/dev/null | xargs -r docker rm -f > /dev/null 2>&1
  local p pid
  for p in /proc/[0-9]*; do
    pid=${p#/proc/}
    [[ "$pid" == "$$" || "$pid" == "$BASHPID" ]] && continue
    # 别的用户的进程读不了 environ（Permission denied），整段不出声
    if { tr '\0' '\n' < "$p/environ"; } 2> /dev/null | grep -qxF "COWORK_CI_MARK=$COWORK_CI_MARK"; then kill -9 "$pid" 2> /dev/null; fi
  done
  return 0
}

rc=0
stage clone clone || rc=$?
if ((rc == 0)); then
  # SUBDIR 给了就进去再跑；被测的提交里没有这个目录算失败（日志在私有的那份里）
  cd "$W/src${SUBDIR:+/$SUBDIR}" || rc=1
  # 测试用不着令牌，不传给它（打包要用它下载 cowork-runtime 的包）
  [[ "$MODE" == bundle ]] || unset COWORK_TOKEN
  case "$MODE" in
    unit) stage "npm test" unit || rc=$? ;;
    linux) stage "npm run test:container" linux || rc=$? ;;
    bundle) stage "打包、装一遍" bundle || rc=$? ;;
  esac
fi
cd "$W" || true
stage cleanup cleanup || true

echo "$rc" > "$W/st/rc-$MODE"
pub "COWORK-END rc=$rc"
exit "$rc"
