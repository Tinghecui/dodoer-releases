#!/bin/bash
# 把本仓库的一个提交同步成公开仓库 Tinghecui/dodoer-releases 的一个干净提交（规则见 COWORK.md「公开镜像」）：
# 导出该提交的文件 → 删掉 .github/public/exclude.txt 列的 → .github/public/workflows 挪到 .github/workflows、.github/public/readme 换掉根目录的 README →
# 按 denylist.txt / allowlist.txt 扫一遍，命中就不推 → 在公开仓库里做一个提交（作者固定、信息只带主题行；推 main 时再列上合进来的 PR）推上去。
# 公开仓库的历史和本仓库无关：main 是一条线，每个提交对应本仓库 product 分支的一次推送；PR 分支 pr/<n> 是 main 上的一个提交。
# 推 main 时提交说明里列出上一次同步以来合进来的 PR（「- 标题（#号）」，标题也过 denylist），公开那边的 release-train.yml 拿它写更新说明。
#
#   用法：scripts/public-sync.sh export <ref> <目录>                  只导出、扫描，不碰公开仓库（本地自查用）
#        scripts/public-sync.sh push <ref> main                       推到公开仓库的 main（树没变就不推）
#        scripts/public-sync.sh push <ref> pr/<n>                     以公开 main 为父做一个提交，强推到 pr/<n>
#                                                                     （PR 同步的是 GitHub 合出来的「product + PR」，SOURCE_REF 指 PR 头，见下）
#        scripts/public-sync.sh push <ref> macos/pr/<n>               同上，推到 macos/pr/<n>（PR 打了 macos-build 标签，那边的 desktop-macos 编它）
#        scripts/public-sync.sh push <ref> linux/pr/<n>               同上，推到 linux/pr/<n>（PR 打了 linux-desktop 标签，那边的 desktop-linux 编 Linux 桌面版、跑 WebDriver 冒烟）
#        scripts/public-sync.sh push <ref> desktop/pr/<n>             同上，推到 desktop/pr/<n>（PR 打了 desktop-e2e 标签或改到了桌面文件，那边的 desktop-e2e 跑 WebdriverIO）
#        scripts/public-sync.sh push <ref> qa/<run>                   同上，推到 qa/<run>（AI QA 要测没发版的代码，那边的 qa-package 编包；.cowork/ai-qa/build-package.sh）
#        scripts/public-sync.sh tag <tag>                             同步 tag（树和公开 main 一样就打在 main 上）
#        scripts/public-sync.sh push <ref> windows/pr/<n>             同上，推到 windows/pr/<n>（PR 打了 windows-build 标签，那边的 desktop-windows 编 Windows 桌面包、冒烟，不发）
#        scripts/public-sync.sh push <ref> e2e/pr/<n>                 同上，推到 e2e/pr/<n>（PR 打了 e2e-pr 标签或改到了 e2e/pr-paths.txt 列的文件，那边的 e2e-pr 跑网页 e2e 快测，只报告）
#        scripts/public-sync.sh delete pr/<n>|macos/pr/<n>|linux/pr/<n>|desktop/pr/<n>|windows/pr/<n>|e2e/pr/<n>  删公开仓库的分支
#   环境：PUBLIC_REPO（默认 git@github.com:Tinghecui/dodoer-releases.git）、PUBLIC_DIR（公开仓库的 clone 放哪，默认临时目录）；
#        push / tag / delete 要能 ssh 推公开仓库（GIT_SSH_COMMAND 指定 deploy key，见 .github/workflows/public-sync.yml）。
#        GITHUB_OUTPUT 有就写 commit=<公开仓库的提交>。
#        SOURCE_REF（只给 pr/<n>、macos/pr/<n>）：<ref> 是要测的代码（PR 和 product 的合并提交），CI 结果报给 SOURCE_REF
#        （PR 的头提交，必需检查认的是它）：提交说明的主题行和 `source:` 取它，另加一行 `merged-with: cowork-codeg@<product 的提交>`。
set -euo pipefail

cmd="${1:?用法见文件头}"
root="$(cd "$(dirname "$0")/.." && pwd)"
cd "$root"
cfg="$root/.github/public"
PUBLIC_REPO="${PUBLIC_REPO:-git@github.com:Tinghecui/dodoer-releases.git}"
AUTHOR_NAME=Tinghecui
AUTHOR_EMAIL=54262737+Tinghecui@users.noreply.github.com

fail() { echo "::error::$*" >&2; exit 1; }
tmp="$(mktemp -d)"; trap 'rm -rf "$tmp"' EXIT

deny="$tmp/deny.re" allow="$tmp/allow.re"
grep -v '^[[:space:]]*#' "$cfg/denylist.txt" | grep -v '^[[:space:]]*$' > "$deny"
grep -v '^[[:space:]]*#' "$cfg/allowlist.txt" | grep -v '^[[:space:]]*$' > "$allow"

# 扫描：第一个参数是目录或文件，其余是额外要扫的文本（提交信息）。命中返回 1
scan() {
  local target="$1"; shift
  local hits="$tmp/hits"
  : > "$hits"
  # -I 跳过二进制；allowlist 为空时 grep -f 空文件会什么都不匹配，所以单独处理
  if [[ -d "$target" ]]; then grep -rEIin -f "$deny" "$target" >> "$hits" || true
  else grep -EIin -f "$deny" "$target" >> "$hits" || true; fi
  for text in "$@"; do printf '%s\n' "$text" | grep -EIin -f "$deny" | sed 's/^/（提交信息）:/' >> "$hits" || true; done
  if [[ -s "$allow" ]]; then grep -vEi -f "$allow" "$hits" > "$hits.final" || true; else cp "$hits" "$hits.final"; fi
  if [[ -s "$hits.final" ]]; then
    echo "::error::导出的内容命中 .github/public/denylist.txt，不同步。命中的行："
    sed "s#^$target/##" "$hits.final" | cut -c1-300 | head -50
    return 1
  fi
}

# 导出 <ref> 到 <目录>：去掉 exclude.txt 列的，workflows 挪位，再扫描
export_tree() {
  local ref="$1" out="$2"
  mkdir -p "$out"
  git archive "$ref" | tar -x -C "$out"
  while IFS= read -r line; do
    line="${line%%#*}"; line="${line%"${line##*[![:space:]]}"}"
    [[ -z "$line" ]] && continue
    # shellcheck disable=SC2086
    (cd "$out" && rm -rf -- $line)
  done < "$cfg/exclude.txt"
  # 兜底：exclude.txt 是一张「删掉哪些」的清单，漏一行就整个目录公开了。control/、.cowork/、.coteam/ 和 push-relay/ 不靠那张清单一处把关，
  # 删完还在就不同步（清单里的那行被改掉、删掉时走到这里）
  local private
  for private in control .cowork .coteam push-relay; do
    [[ ! -e "$out/$private" ]] || fail "导出的内容里还有 $private/（.github/public/exclude.txt 里那一行没了？），不同步"
  done
  if [[ -d "$out/.github/public/workflows" ]]; then
    mkdir -p "$out/.github"
    rm -rf "$out/.github/workflows"
    mv "$out/.github/public/workflows" "$out/.github/workflows"
  fi
  # 公开仓库自己的 README（中英两份）：根目录的 README 是上游 Codeg 的原文，留着不改免得合上游冲突，公开那边换成这两份
  if [[ -d "$out/.github/public/readme" ]]; then
    cp "$out/.github/public/readme/README.md" "$out/README.md"
    cp "$out/.github/public/readme/README.en.md" "$out/README.en.md"
  fi
  rm -rf "$out/.github/public"
  [[ -f "$out/package.json" && -d "$out/src-tauri" ]] || fail "导出的目录不像 codeg 的代码：$out"
}

# 公开仓库的 clone（只要 main 的最新一个提交；tag 的那次会按需拉）
public_clone() {
  if [[ -z "${PUBLIC_DIR:-}" ]]; then PUBLIC_DIR="$tmp/public"; fi
  if [[ ! -d "$PUBLIC_DIR/.git" ]]; then
    git clone -q --depth=1 --branch main "$PUBLIC_REPO" "$PUBLIC_DIR"
  else
    git -C "$PUBLIC_DIR" fetch -q --depth=1 origin main
    git -C "$PUBLIC_DIR" checkout -q -B main origin/main
  fi
  git -C "$PUBLIC_DIR" config user.name "$AUTHOR_NAME"
  git -C "$PUBLIC_DIR" config user.email "$AUTHOR_EMAIL"
}

# 把导出的目录写成公开仓库里的一棵树（不动工作区的文件，只用临时索引），输出树的 id
write_tree() {
  local src="$1"
  (cd "$PUBLIC_DIR" && GIT_INDEX_FILE="$tmp/index" git read-tree --empty \
    && GIT_INDEX_FILE="$tmp/index" GIT_WORK_TREE="$src" git add -A -f . \
    && GIT_INDEX_FILE="$tmp/index" git write-tree)
}

# 一行文本命中 denylist（allowlist 放行的不算）返回 0
denied() {
  local hits
  hits=$(printf '%s\n' "$1" | grep -EIi -f "$deny" || true)
  if [[ -n "$hits" && -s "$allow" ]]; then hits=$(printf '%s\n' "$hits" | grep -vEi -f "$allow" || true); fi
  [[ -n "$hits" ]]
}

# <上一次同步的提交> <这次的提交>：这段里合进 product 的 PR，一行一个「- 标题（#号）」。标题命中 denylist 的写成「一项内部改动」；
# 上一次同步的提交不知道、不在本地（checkout 不够深）或不是祖先时什么都不列（说明里少几行，不影响同步）。
# 只改了 control/、push-relay/ 的 PR 不列：这两个目录不同步，公开的更新说明里不该出现它的标题
pr_list() {
  local from="$1" to="$2" c n title files
  [[ -n "$from" ]] && git cat-file -e "$from^{commit}" 2>/dev/null && git merge-base --is-ancestor "$from" "$to" || return 0
  while read -r c; do
    [[ "$(git log -1 --format=%s "$c")" =~ ^Merge\ pull\ request\ \#([0-9]+)\  ]] || continue
    n="${BASH_REMATCH[1]}"
    # 合并提交相对第一父提交改的文件全在 control/、push-relay/ 下就跳过；比不出来（第一父提交不在本地）或一个文件都没改的照旧列
    if files=$(git diff --name-only "$c^1" "$c" 2>/dev/null) && [[ -n "$files" ]] && ! grep -Eqv '^(control|push-relay)/' <<< "$files"; then continue; fi
    # PR 标题是合并提交说明的第一行正文；去掉 feat(cowork): 这种前缀
    title=$(git log -1 --format=%b "$c" | sed '/^[[:space:]]*$/d' | head -1 | sed -E 's/^[a-z]+(\([^)]*\))?!?: *//')
    [[ -n "$title" ]] || continue
    if denied "$title"; then title="一项内部改动"; fi
    printf -- '- %s（#%s）\n' "$title" "$n"
  done < <(git log --first-parent --merges --reverse --format=%H "$from..$to")
}

commit_tree() { # <tree> <parent> <message>
  (cd "$PUBLIC_DIR" && GIT_AUTHOR_NAME=$AUTHOR_NAME GIT_AUTHOR_EMAIL=$AUTHOR_EMAIL GIT_COMMITTER_NAME=$AUTHOR_NAME GIT_COMMITTER_EMAIL=$AUTHOR_EMAIL \
    git commit-tree "$1" -p "$2" -m "$3")
}

case "$cmd" in
  export)
    ref="${2:?ref}"; out="${3:?目录}"
    export_tree "$ref" "$out"
    scan "$out" "$(git log -1 --format=%s "$ref")"
    echo "导出到 ${out}，扫描通过"
    ;;
  push)
    ref="${2:?ref}"; branch="${3:?main、pr/<n>、macos/pr/<n> 或 qa/<run>}"
    tree_sha=$(git rev-parse "$ref^{commit}")
    sha=$tree_sha merged=""
    if [[ -n "${SOURCE_REF:-}" ]]; then
      [[ "$branch" == pr/* || "$branch" == macos/pr/* || "$branch" == linux/pr/* || "$branch" == desktop/pr/* || "$branch" == windows/pr/* || "$branch" == e2e/pr/* ]] || fail "SOURCE_REF 只给 pr/<n>、macos/pr/<n>、linux/pr/<n>、desktop/pr/<n>、windows/pr/<n>、e2e/pr/<n> 用：$branch"
      sha=$(git rev-parse "$SOURCE_REF^{commit}")
      if [[ "$sha" != "$tree_sha" ]]; then
        # 合并提交的第二个父提交必须是 PR 头，第一个是当时的 product
        [[ "$(git rev-parse -q --verify "$tree_sha^2" || true)" == "$sha" ]] || fail "$tree_sha 不是 $sha 和 product 的合并提交"
        merged=$(git rev-parse "$tree_sha^1")
      fi
    fi
    subject=$(git log -1 --format=%s "$sha")
    export_tree "$tree_sha" "$tmp/export"
    scan "$tmp/export" "$subject"
    # qa/<run> 推上去就是为了让公开仓库编包，标题里的 [skip ci] 之类要拿掉，不然 GitHub 不触发 qa-package：
    # AI QA 提交测试记忆的标题带 [skip ci]，紧接着再跑一轮时它正好是分支最新的提交（2026-11-12 run 43252995910，等了十分钟没有 run）
    if [[ "$branch" == qa/* ]]; then
      subject=$(printf '%s\n' "$subject" | sed -E 's/ *\[(skip ci|ci skip|no ci|skip actions|actions skip)\]//Ig')
      subject="${subject:-qa}"
    fi
    public_clone
    base=$(git -C "$PUBLIC_DIR" rev-parse origin/main)
    tree=$(write_tree "$tmp/export")
    msg="$subject

${merged:+merged-with: cowork-codeg@$merged
}source: cowork-codeg@${sha}"
    if [[ "$branch" == main ]]; then
      if [[ "$tree" == "$(git -C "$PUBLIC_DIR" rev-parse "$base^{tree}")" ]]; then
        echo "公开 main 已经是这棵树（${base}），不用推"; commit=$base
      else
        prev=$(git -C "$PUBLIC_DIR" log -1 --format=%B "$base" | sed -nE 's/^source: cowork-codeg@([0-9a-f]{40})$/\1/p' | tail -1)
        prs=$(pr_list "$prev" "$sha")
        if [[ -n "$prs" ]]; then msg=$(printf '%s\n\n%s\n\nsource: cowork-codeg@%s' "$subject" "$prs" "$sha"); fi
        commit=$(commit_tree "$tree" "$base" "$msg")
        git -C "$PUBLIC_DIR" push -q origin "$commit:refs/heads/main"
        echo "推到公开 main：$commit"
      fi
    elif [[ "$branch" == pr/* || "$branch" == macos/pr/* || "$branch" == linux/pr/* || "$branch" == desktop/pr/* || "$branch" == windows/pr/* || "$branch" == e2e/pr/* || "$branch" == qa/* ]]; then
      # 总是做一个新提交（树和 main 一样也做，CI 要有东西跑），父是公开 main，强推
      commit=$(commit_tree "$tree" "$base" "$msg")
      git -C "$PUBLIC_DIR" push -q -f origin "$commit:refs/heads/$branch"
      echo "推到公开 ${branch}：${commit}（父 ${base}）"
    else
      fail "分支只能是 main、pr/<n>、macos/pr/<n>、linux/pr/<n>、desktop/pr/<n>、windows/pr/<n>、e2e/pr/<n> 或 qa/<run>：$branch"
    fi
    # 写成 if，别写 `[[ ]] && echo`：GITHUB_OUTPUT 为空时（workflow 推 macos/pr/<n> 那次）它是最后一条命令，返回 1，整个脚本就算失败
    if [[ -n "${GITHUB_OUTPUT:-}" ]]; then echo "commit=$commit" >> "$GITHUB_OUTPUT"; fi
    ;;
  tag)
    tag="${2:?tag}"
    git rev-parse -q --verify "refs/tags/$tag" >/dev/null || fail "本仓库没有 tag $tag"
    sha=$(git rev-parse "$tag^{commit}")
    subject=$(git log -1 --format=%s "$sha")
    tagmsg=$(git tag -l --format='%(contents:subject)' "$tag"); tagmsg="${tagmsg:-$tag}"
    export_tree "$sha" "$tmp/export"
    scan "$tmp/export" "$subject" "$tagmsg"
    public_clone
    if git -C "$PUBLIC_DIR" ls-remote --exit-code --tags origin "refs/tags/$tag" >/dev/null; then
      echo "公开仓库已经有 tag ${tag}，不动"; exit 0
    fi
    base=$(git -C "$PUBLIC_DIR" rev-parse origin/main)
    tree=$(write_tree "$tmp/export")
    if [[ "$tree" == "$(git -C "$PUBLIC_DIR" rev-parse "$base^{tree}")" ]]; then
      commit=$base
    else
      # tag 指的不是 product 分支最新的那次推送：单独做一个提交挂在 main 下面打 tag，不动 main
      commit=$(commit_tree "$tree" "$base" "$subject

source: cowork-codeg@${sha}")
    fi
    (cd "$PUBLIC_DIR" && GIT_COMMITTER_NAME=$AUTHOR_NAME GIT_COMMITTER_EMAIL=$AUTHOR_EMAIL git tag -a "$tag" -m "$tagmsg" "$commit" \
      && git push -q origin "refs/tags/$tag")
    echo "公开仓库打了 tag $tag → $commit"
    if [[ -n "${GITHUB_OUTPUT:-}" ]]; then echo "commit=$commit" >> "$GITHUB_OUTPUT"; fi
    ;;
  delete)
    branch="${2:?pr/<n> 或 macos/pr/<n>}"
    [[ "$branch" == pr/* || "$branch" == macos/pr/* || "$branch" == linux/pr/* || "$branch" == desktop/pr/* || "$branch" == windows/pr/* || "$branch" == e2e/pr/* ]] || fail "只删 pr/<n>、macos/pr/<n>、linux/pr/<n>、desktop/pr/<n>、windows/pr/<n> 和 e2e/pr/<n>：$branch"
    public_clone
    if git -C "$PUBLIC_DIR" ls-remote --exit-code --heads origin "$branch" >/dev/null; then
      git -C "$PUBLIC_DIR" push -q origin --delete "$branch" && echo "删了公开仓库的 $branch"
    else
      echo "公开仓库没有 $branch"
    fi
    ;;
  *) fail "不认识的命令 $cmd" ;;
esac
