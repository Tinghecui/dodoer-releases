#!/bin/bash
# PR 上的 e2e 快测用（.github/public/workflows/e2e-pr.yml）：从服务端包起一个裸 codeg-server（没有门户，用 /login?token= 登录），
# 建 demo、docs-site 两个项目并写演示数据，环境写进 <工作目录>/aiqa.env（e2e/web/lib.mjs 读它，AIQA_MODE=bare）。
# 照 AI QA 的 .cowork/ai-qa/seed.sh start + fill 写的（那份不公开，带着预置道具和真智能体），两边的演示数据要一致：
# demo = 3 个提交 + 2 个未提交改动（docs/notes.md 改了一行、新建 src/flags.ts），H1「查看改动」按它断言。
#
# 用法：serve.sh start <cowork-codeg-server-linux-x64.tar.gz> <工作目录>
#       serve.sh stop <工作目录>
set -euo pipefail

git_qa() { git -C "$1" -c user.name=QA -c user.email=qa@example.com "${@:2}"; }

fill() {
  local P=$1 Q=$2
  mkdir -p "$P/src/components" "$P/docs"
  printf '# demo\n\nA small sample project for QA.\n\n- `src/app.ts` entry\n- `docs/` notes\n' > "$P/README.md"
  printf '{ "name": "demo", "version": "1.0.0", "scripts": { "test": "node --test" } }\n' > "$P/package.json"
  printf 'export function greet(name: string): string {\n  return `Hello, ${name}!`\n}\n' > "$P/src/app.ts"
  printf 'export function Button({ label }: { label: string }) {\n  return <button>{label}</button>\n}\n' > "$P/src/components/button.tsx"
  printf '# Notes\n\nFirst note.\n' > "$P/docs/notes.md"
  git -C "$P" init -q -b main 2>/dev/null || true
  git_qa "$P" add -A; git_qa "$P" commit -q -m "init: sample project"
  printf '\nSecond note.\n' >> "$P/docs/notes.md"
  git_qa "$P" commit -q -am "docs: second note"
  printf 'export const VERSION = "1.0.0"\n' > "$P/src/version.ts"
  git_qa "$P" add -A; git_qa "$P" commit -q -m "feat: version constant"
  printf '\nThird note (uncommitted).\n' >> "$P/docs/notes.md"
  printf 'export const DEBUG = false\n' > "$P/src/flags.ts"
  mkdir -p "$Q/guide"
  printf '# Docs site\n' > "$Q/index.md"; printf '# Guide\n' > "$Q/guide/intro.md"
  git -C "$Q" init -q -b main 2>/dev/null || true
  git_qa "$Q" add -A; git_qa "$Q" commit -q -m "init"
}

case "${1:-}" in
  start)
    pkg="${2:?服务端包 tar.gz}"; W="${3:?工作目录}"
    mkdir -p "$W"; W="$(cd "$W" && pwd)"
    L="$W/lib"; H="$W/home"; D="$H/.codeg"; R="$H/work"
    mkdir -p "$L" "$H" "$R" "$W/out/shots"
    tar -xzf "$pkg" -C "$L"
    TOKEN="e2e-$(head -c 12 /dev/urandom | od -An -tx1 | tr -d ' \n')"
    printf '%s\n' "$TOKEN" > "$W/token"; chmod 600 "$W/token"
    [[ -n "${GITHUB_ACTIONS:-}" ]] && echo "::add-mask::$TOKEN"
    PORT="${E2E_PORT:-6897}"
    (
      cd "$H"
      env -i PATH="$PATH" HOME="$H" USER="${USER:-runner}" SHELL=/bin/bash LANG=C.UTF-8 \
        CODEG_HOST=127.0.0.1 CODEG_PORT="$PORT" \
        CODEG_TOKEN_FILE="$W/token" CODEG_DATA_DIR="$D" CODEG_STATIC_DIR="$L/web" \
        CODEG_PROJECTS_ROOT="$R" CODEG_UPDATE_DISABLED=1 CODEG_BRIDGE_PORTS=off CODEG_TELEMETRY_ENV=ci \
        nohup "$L/codeg-server" > "$W/out/server.log" 2>&1 &
      echo $! > "$W/server.pid"
    )
    URL="http://127.0.0.1:$PORT"
    for _ in $(seq 1 60); do curl -sf -o /dev/null "$URL/" && break; sleep 1; done
    curl -sf -o /dev/null "$URL/" || { echo "服务 60 秒没起来（日志在 out/server.log）"; exit 1; }
    api() { curl -sf -X POST -H "Authorization: Bearer $TOKEN" -H 'content-type: application/json' "$URL/api/$1" -d "$2"; }
    api health '{}' > /dev/null
    api cowork_create_project '{"name":"demo"}' > /dev/null
    api cowork_create_project '{"name":"docs-site"}' > /dev/null
    fill "$R/demo" "$R/docs-site"
    {
      echo "AIQA_MODE=bare"
      echo "AIQA_URL=$URL"
      echo "AIQA_TOKEN=$TOKEN"
      echo "AIQA_PROJECT_DIR=$R/demo"
      echo "AIQA_VERSION=$(cat "$L/COWORK-VERSION" 2>/dev/null || echo ?)"
      echo "AIQA_SHOTS_DIR=$W/out/shots"
      echo "AIQA_NOTES=$W/out/notes.md"
    } > "$W/aiqa.env"
    echo "起好了：版本 $(cat "$L/COWORK-VERSION" 2>/dev/null || echo ?)"
    ;;
  stop)
    W="${2:?工作目录}"
    if [[ -f "$W/server.pid" ]]; then kill "$(cat "$W/server.pid")" 2>/dev/null || true; fi
    ;;
  *) echo "用法：serve.sh start <包> <工作目录> | stop <工作目录>" >&2; exit 2 ;;
esac
