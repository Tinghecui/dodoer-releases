// 回归（#2590）：文件名末尾带空格时，变更面板里差异能看到内容，回车提交能成功。
// 用例在 alice 的 work 目录下另建一个 git 项目：先提交一个末尾带空格的文件，再改它一行（已跟踪的改动，回车提交一定带上它）。
// 最后再建一个未跟踪文件，从提交框下面的「选择」勾上它一起提交（#2590 定下的提示）。
// 用完从工作区移除、目录删掉。不改 alice 的设置，不碰 demo。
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
  )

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

test("R2590 文件名末尾带空格时差异是空的、提交失败", async ({ page }) => {
  test.skip(
    !COWORK,
    "只在现搭的真 Cowork 上走（要另建一个项目目录放末尾带空格的文件，用完删掉）"
  )
  watchPageErrors(page)
  const NAME = `r2590-${uniq()}`
  const dir = `${WORK}/${NAME}`
  // 末尾带一个空格的文件名；页面上找它时按去掉空格的写法找（Playwright 比文字时会压空白）
  const FILE = "r2590 trailing "
  const SHOWN = FILE.trim()
  const LINE = `r2590 added ${NAME}`
  const MESSAGE = `R2590 ${NAME}`
  asAlice(
    "sh",
    "-c",
    'mkdir -p "$1" && cd "$1" && git init -q -b main && printf "base\\n" > "$2" && git add -A' +
      ' && git -c user.name=alice -c user.email=alice@cowork.test commit -q -m "init"' +
      ' && printf "base\\n%s\\n" "$3" > "$2"',
    "sh",
    dir,
    FILE,
    LINE
  )
  let folderId = 0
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
    await openProject(page, NAME)

    await point(
      `变更页签里点开末尾带空格的文件，差异里能看到新加的那行 ${LINE}`,
      "文件名末尾带空格时变更面板的差异是空的",
      async () => {
        const aux = await auxTab(page, "变更")
        const row = aux.getByText(SHOWN, { exact: true }).first()
        await expect(row).toBeVisible({ timeout: 25_000 })
        await row.click()
        await expect(
          page
            .locator(".monaco-editor .view-lines")
            .filter({ hasText: LINE })
            .first()
        ).toBeVisible({ timeout: 20_000 })
        await shot(page, "R2590", "diff-trailing-space")
      }
    )

    await point(
      "在变更面板填提交信息回车，提交成功，仓库里没有剩下没提交的改动",
      "文件名末尾带空格时变更面板提交失败",
      async () => {
        const aux = await auxTab(page, "变更")
        const box = aux.getByRole("textbox", { name: "提交信息（回车提交）" })
        await expect(box).toBeVisible({ timeout: 15_000 })
        await box.fill(MESSAGE)
        await box.press("Enter")
        await expect
          .poll(
            () => asAlice("git", "-C", dir, "log", "-1", "--format=%s").trim(),
            { timeout: 30_000 }
          )
          .toBe(MESSAGE)
        expect(asAlice("git", "-C", dir, "status", "--porcelain")).toBe("")
        await expect(aux.getByText(SHOWN, { exact: true })).toHaveCount(0, {
          timeout: 20_000,
        })
        await expect(page.getByText(/fatal: pathspec/)).toHaveCount(0)
      }
    )

    // 回车只提交已跟踪的改动；新文件没勾时提交框下面要说出来，并能从那里勾上一起提交
    const NEW_FILE = "r2590 new "
    const NEW_MESSAGE = `R2590 new ${NAME}`
    asAlice("sh", "-c", 'printf "new\\n" > "$1/$2"', "sh", dir, NEW_FILE)
    await point(
      "新建一个未跟踪文件后，提交框下面显示「另有 1 个新文件不会提交」和「选择」；选上它再回车，它也一起提交了",
      "变更面板直接回车不带新文件，界面上也没说",
      async () => {
        const aux = await auxTab(page, "变更")
        await expect(aux.getByText("另有 1 个新文件不会提交")).toBeVisible({
          timeout: 25_000,
        })
        await aux.getByRole("button", { name: "选择", exact: true }).click()
        await page
          .getByRole("dialog")
          .getByRole("button", { name: "完成", exact: true })
          .click()
        await expect(aux.getByText("同时提交 1 个未跟踪文件")).toBeVisible({
          timeout: 10_000,
        })
        const box = aux.getByRole("textbox", { name: "提交信息（回车提交）" })
        await box.fill(NEW_MESSAGE)
        await box.press("Enter")
        await expect
          .poll(
            () => asAlice("git", "-C", dir, "log", "-1", "--format=%s").trim(),
            { timeout: 30_000 }
          )
          .toBe(NEW_MESSAGE)
        expect(asAlice("git", "-C", dir, "status", "--porcelain")).toBe("")
        await shot(page, "R2590", "untracked-picked")
      }
    )
  } finally {
    if (folderId)
      await api(page, ME.url, "remove_folder_from_workspace", {
        folderId,
      }).catch(() => {})
    try {
      asAlice("rm", "-rf", dir)
    } catch {}
  }
})
