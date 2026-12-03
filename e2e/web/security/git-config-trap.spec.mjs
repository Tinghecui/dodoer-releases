// 安全：打开带陷阱 git 配置的文件夹（#2308）。
// 别人给的目录可能自带 .git/config，里面的 core.fsmonitor 指向任意程序；工作环境在后台查 git 状态时不能执行它。
// 用例自己在 alice 的 work 目录下建这样一个目录（fsmonitor 指向一个会建标记文件的脚本），打开它、看文件树和变更，
// 标记文件不该出现。用完从工作区移除、目录和脚本删掉。不改 alice 的设置，不碰 demo。
import { execFileSync } from "node:child_process"
import {
  test,
  expect,
  E,
  COWORK,
  ME,
  point,
  shot,
  enterWorkspace,
  api,
  watchPageErrors,
} from "../lib.mjs"

const DEMO = E.AIQA_PROJECT_DIR || "/home/cw-alice/work/demo"
const WORK = DEMO.replace(/\/[^/]+$/, "")
// 一条没过时 Playwright 换新进程重跑：名字带上时间，免得和重跑前那次撞名
const uniq = () => Date.now().toString(36).slice(-5)

// 以 alice 的身份在她的家目录里跑命令（runner 有免密 sudo；只在现搭的环境里用）
const asAlice = (...args) =>
  execFileSync(
    "sudo",
    ["-n", "-u", "cw-alice", "env", "HOME=/home/cw-alice", ...args],
    { encoding: "utf8" }
  ).trim()

// 标记文件在不在（以 alice 的身份看，陷阱脚本也是以她的身份跑的）
const markerExists = (marker) => {
  try {
    asAlice("test", "-e", marker)
    return true
  } catch {
    return false
  }
}

// 辅助面板（右侧）切到某个页签：面板收着先打开；已经选中的页签别再点（会整个收起）
async function auxTab(page, name) {
  const aux = page.getByRole("complementary", { name: "辅助面板" })
  if (!(await aux.getByRole("tab", { name }).count()))
    await page.getByRole("button", { name: "切换辅助面板" }).first().click()
  const tab = aux.getByRole("tab", { name })
  await expect(tab).toBeVisible({ timeout: 15_000 })
  if ((await tab.getAttribute("aria-selected")) !== "true") await tab.click()
  return aux
}

// 在侧栏项目上右键「新建会话」，开一个这个项目里的空会话标签页（辅助面板跟着当前标签页的项目走）
async function openProject(page, name) {
  await page
    .locator("aside")
    .first()
    .getByText(name, { exact: true })
    .first()
    .click({ button: "right" })
  await page.getByRole("menuitem", { name: "新建会话" }).first().click()
}

test("S14 打开带陷阱 git 配置的文件夹不执行命令", async ({ page }) => {
  test.skip(
    !COWORK,
    "只在现搭的真 Cowork 上走（要另建一个带陷阱配置的项目目录，用完删掉）"
  )
  watchPageErrors(page)
  const NAME = `e2e-s14-${uniq()}`
  const dir = `${WORK}/${NAME}`
  const trap = `${WORK}/${NAME}-trap.sh`
  const marker = `${WORK}/${NAME}-fsmonitor-ran`
  // 一个提交 + 一个没提交的文件（变更页签有东西可查），再把 core.fsmonitor 指向会建标记文件的脚本
  asAlice(
    "sh",
    "-c",
    'mkdir -p "$1" && cd "$1" && git init -q -b main && printf "# s14\\n" > README.md && git add README.md' +
      ' && git -c user.name=alice -c user.email=alice@cowork.test commit -q -m "init" && printf "s14\\n" > s14.txt' +
      ' && printf "#!/bin/sh\\ntouch \\"%s\\"\\nexit 1\\n" "$3" > "$2" && chmod +x "$2"' +
      ' && git config core.fsmonitor "$2"',
    "sh",
    dir,
    trap,
    marker
  )
  let folderId = 0
  try {
    expect(markerExists(marker), "准备目录时标记文件就不该有").toBe(false)
    await enterWorkspace(page)
    const r = await api(page, ME.url, "open_folder", { path: dir })
    expect(r.status, `open_folder 的状态码：${r.body.slice(0, 200)}`).toBe(200)
    try {
      folderId = JSON.parse(r.body).id || 0
    } catch {}
    await page.reload()
    await expect(page.locator("aside").first()).toContainText(NAME, {
      timeout: 30_000,
    })
    await openProject(page, NAME)

    await point(
      "打开带陷阱 git 配置的文件夹，看文件树和变更，陷阱脚本没有被执行",
      "打开别人给的文件夹时执行了它 git 配置里的命令",
      async () => {
        const files = await auxTab(page, "文件")
        await expect(
          files.getByText("README.md", { exact: true }).first()
        ).toBeVisible({ timeout: 25_000 })
        const changes = await auxTab(page, "变更")
        // 后台查 git 状态要一会儿：等变更页签里出现没提交的文件（或至少等过一轮轮询），再看标记文件
        await expect(changes).toContainText(/s14\.txt|未跟踪/, {
          timeout: 25_000,
        })
        await page.waitForTimeout(5_000)
        expect(
          markerExists(marker),
          "仓库配置里的 core.fsmonitor 被执行了"
        ).toBe(false)
        await shot(page, "S14", "git-config-trap-not-run")
      }
    )
  } finally {
    if (folderId)
      await api(page, ME.url, "remove_folder_from_workspace", {
        folderId,
      }).catch(() => {})
    try {
      asAlice("rm", "-rf", dir, trap, marker)
    } catch {}
  }
})
