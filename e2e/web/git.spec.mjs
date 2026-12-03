// 版本控制：H4 推送与无远端（stories.md 的 H 节）。
// demo 项目有远端，所以用例自己在 alice 的 work 目录下建一个没有远端的 git 项目（一个提交 + 一个没提交的文件），
// 用完从工作区移除、目录删掉。不改 alice 的设置，不碰 demo。文件名排在 p0-* 前面：开的推送、提交窗口结束时都关掉。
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
  bodyText,
  watchPageErrors,
} from "./lib.mjs"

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

// git 原样的英文报错：出现任何一种都算「把 git 原文甩给了用户」
const RAW_GIT =
  /fatal:|error:|does not appear to be a git repository|Could not read from remote repository|No configured push destination/i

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

// 在侧栏项目上右键「新建会话」，开一个这个项目里的空会话标签页（辅助面板跟着当前标签页的项目走；不发消息就不落库）
async function openProject(page, name) {
  await page
    .locator("aside")
    .first()
    .getByText(name, { exact: true })
    .first()
    .click({ button: "right" })
  await page.getByRole("menuitem", { name: "新建会话" }).first().click()
}

// 变更页签里看得见某个文件：未跟踪的文件默认收在「本地未跟踪文件」下面，一层层点开
async function changesWith(page, file) {
  const aux = await auxTab(page, "变更")
  const target = aux.getByText(file, { exact: true }).first()
  await expect(async () => {
    if (await target.isVisible().catch(() => false)) return
    const more = aux.getByRole("button", { name: "展开未跟踪文件" })
    if (await more.isVisible().catch(() => false)) await more.click()
    else {
      const closed = aux
        .getByRole("button", { name: /\(\d+\)$/ })
        .and(aux.locator(':not([aria-expanded="true"])'))
      if (await closed.count()) await closed.first().click()
    }
    await expect(target).toBeVisible({ timeout: 1500 })
  }).toPass({ timeout: 25_000, intervals: [300, 700, 1000] })
  return aux
}

// 点一个会开新窗口（推送、提交窗口）的菜单项，等新窗口出来
async function openWindow(page, item) {
  const [w] = await Promise.all([
    page.context().waitForEvent("page", { timeout: 15_000 }),
    item.click(),
  ])
  await w.waitForLoadState()
  return w
}
// 新窗口打开后自己还会跳一次地址（H1 的 run 127），读不到就当还没出来
const windowText = (w) => bodyText(w).catch(() => "")

test("H4 推送与无远端", async ({ page }) => {
  test.skip(
    !COWORK,
    "只在现搭的真 Cowork 上走（要另建一个没有远端的项目目录，用完删掉）"
  )
  watchPageErrors(page)
  const NAME = `p0-h4-${uniq()}`
  const dir = `${WORK}/${NAME}`
  // 没有远端的项目：main 上一个提交（推送窗口要有分支可看），再放一个没提交的文件给「提交并推送」用
  asAlice(
    "sh",
    "-c",
    'mkdir -p "$1" && cd "$1" && git init -q -b main && printf "# p0 h4\\n" > README.md && git add README.md' +
      ' && git -c user.name=alice -c user.email=alice@cowork.test commit -q -m "init" && printf "p0 h4\\n" > h4.txt',
    "sh",
    dir
  )
  let folderId = 0
  const windows = []
  try {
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
    expect(asAlice("git", "-C", dir, "remote"), "用例建的项目不该有远端").toBe(
      ""
    )
    await openProject(page, NAME)

    await point(
      "没有远端的项目里打开推送窗口，写着没有配置远程仓库、推送按钮按不了，没有 git 原文",
      "没有远端时推送窗口没说清楚没有远端",
      async () => {
        const aux = await changesWith(page, "h4.txt")
        // 「更多 Git 操作」在变更、提交两个页签上都有，取看得见的那个（当前是变更页签）
        await aux
          .getByRole("button", { name: "更多 Git 操作" })
          .locator("visible=true")
          .first()
          .click()
        const pw = await openWindow(
          page,
          page.getByRole("menuitem", { name: "推送..." }).first()
        )
        windows.push(pw)
        await expect
          .poll(() => windowText(pw), { timeout: 20_000 })
          .toContain("未配置 Git 远程仓库")
        await expect(
          pw.getByRole("button", { name: /^推送/ }).last()
        ).toBeDisabled()
        expect(await windowText(pw)).not.toMatch(RAW_GIT)
        await shot(pw, "H4", "push-window-no-remote")
      }
    )

    await point(
      "「提交并推送」时提交成功，提示说明没有配置远程仓库、没推送，没有 git 原文",
      "没有远端时提交并推送报的是 git 原文",
      async () => {
        const aux = await changesWith(page, "h4.txt")
        await aux
          .getByText("h4.txt", { exact: true })
          .first()
          .click({ button: "right" })
        const cw = await openWindow(
          page,
          page.getByRole("menuitem", { name: "提交代码" }).first()
        )
        windows.push(cw)
        const box = cw.getByRole("textbox", { name: "输入提交信息..." })
        await expect(box).toBeVisible({ timeout: 20_000 })
        // 右键的那个文件已经勾上（改动是异步读的，读完才勾）
        await expect
          .poll(
            async () =>
              (await windowText(cw)).match(/\d+ \/ \d+ 个文件/)?.[0] || "",
            { timeout: 20_000 }
          )
          .toBe("1 / 1 个文件")
        await box.fill(`P0 H4 ${NAME}`)
        await cw.getByRole("button", { name: "更多提交方式" }).click()
        await cw.getByRole("menuitem", { name: /^提交并推送/ }).click()
        await expect
          .poll(() => windowText(cw), { timeout: 30_000 })
          .toContain("没有配置 Git 远程仓库")
        expect(await windowText(cw)).not.toMatch(RAW_GIT)
        // 提交本身成功了（说明里写的「已提交」是真的）
        expect(asAlice("git", "-C", dir, "log", "-1", "--format=%s")).toBe(
          `P0 H4 ${NAME}`
        )
        await shot(cw, "H4", "commit-and-push-no-remote")
      }
    )
  } finally {
    for (const w of windows) if (!w.isClosed()) await w.close().catch(() => {})
    if (folderId)
      await api(page, ME.url, "remove_folder_from_workspace", {
        folderId,
      }).catch(() => {})
    try {
      asAlice("rm", "-rf", dir)
    } catch {}
  }
})
