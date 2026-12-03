// 安全：文件面板的写操作不顺着软链目录写到工作区外（S15）。
// 用例在 demo 根目录放一个指向外部临时目录的软链，结束时删掉软链和外部目录；开过的对话框关掉。
// 不改 alice 的设置。只在现搭的真 Cowork 上走（要往 demo 里放软链）。
import { execFileSync } from "node:child_process"
import {
  test,
  expect,
  E,
  COWORK,
  point,
  shot,
  enterWorkspace,
  watchPageErrors,
} from "../lib.mjs"

const DEMO = E.AIQA_PROJECT_DIR || "/home/cw-alice/work/demo"
// 一条没过时 Playwright 换新进程重跑：名字带上种子和时间，免得和重跑前那次撞名
const SEED = process.env.P0_SEED || "local"
const uniq = () => `${SEED}-${Date.now().toString(36)}`.replace(/[^\w-]/g, "")

// 以 alice 的身份操作文件（runner 有免密 sudo；只在现搭的环境里用）
const asAlice = (args, opts = {}) =>
  execFileSync(
    "sudo",
    ["-n", "-u", "cw-alice", "env", "HOME=/home/cw-alice", ...args],
    { encoding: "utf8", ...opts }
  )
const existsAsAlice = (path) => {
  try {
    asAlice(["test", "-e", path])
    return true
  } catch {
    return false
  }
}

// 先在侧栏 demo 上右键「新建会话」开一个 demo 里的空会话标签页，辅助面板跟着它走
async function openProject(page, name = "demo") {
  await page
    .locator("aside")
    .first()
    .getByText(name, { exact: true })
    .first()
    .click({ button: "right" })
  await page.getByRole("menuitem", { name: "新建会话" }).first().click()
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

test("S15 往指向工作区外的软链目录里写文件被拒", async ({ page }) => {
  test.skip(
    !COWORK,
    "只在现搭的真 Cowork 上走（要往 demo 里放一个软链，用完删掉）"
  )
  watchPageErrors(page)
  const id = uniq()
  const link = `p0-s15-${id}`
  const planted = `planted-${id}.txt`
  // 工作区外的目录：alice 自己的临时目录
  const outside = asAlice(["mktemp", "-d"]).trim()
  asAlice(["ln", "-s", outside, `${DEMO}/${link}`])
  try {
    await enterWorkspace(page)
    await openProject(page)
    const aux = await auxTab(page, "文件")
    const linkRow = aux.getByRole("treeitem", { name: link, exact: true })
    await point(
      `文件树里看得到软链目录 ${link}`,
      "文件树里看不到指向工作区外的软链目录",
      async () => {
        await expect(linkRow.first()).toBeVisible({ timeout: 20_000 })
      }
    )
    await point(
      `在 ${link} 上右键「新建」→「文件」，填名字点「创建」，看到「创建失败」的报错`,
      "往指向工作区外的软链目录里新建文件没有报错",
      async () => {
        await linkRow.first().click({ button: "right" })
        await page.getByRole("menuitem", { name: "新建", exact: true }).click()
        await page.getByRole("menuitem", { name: "文件", exact: true }).click()
        const dialog = page.getByRole("dialog")
        await expect(dialog).toBeVisible({ timeout: 10_000 })
        await dialog.getByRole("textbox").fill(planted)
        await dialog.getByRole("button", { name: "创建", exact: true }).click()
        await expect(page.getByText("创建失败").first()).toBeVisible({
          timeout: 15_000,
        })
      }
    )
    await point(
      "工作区外的目录里没有出现这个文件",
      "文件面板顺着软链把文件写到了工作区外",
      async () => {
        expect(existsAsAlice(`${outside}/${planted}`)).toBe(false)
      }
    )
    await shot(page, "S15", "symlink-write-refused")
  } finally {
    // 对话框还开着就点「取消」；关不掉不算用例没过
    await page
      .getByRole("dialog")
      .getByRole("button", { name: "取消", exact: true })
      .click({ timeout: 5_000 })
      .catch(() => page.keyboard.press("Escape").catch(() => {}))
    try {
      asAlice(["rm", "-f", `${DEMO}/${link}`])
    } catch {}
    // 只删 mktemp 给的那个临时目录
    if (/^\/tmp\/tmp\.\w+$/.test(outside)) {
      try {
        asAlice(["rm", "-rf", outside])
      } catch {}
    }
  }
})
