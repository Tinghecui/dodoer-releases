// 回归（#2348）：编辑器保存不顺着软链目录写到工作区外。
// 用例在 demo 根目录放一个指向外部临时目录的软链，外部目录里放 note.txt；结束时关掉开过的文件标签，删掉软链和外部目录。
// 用 .txt 不用 .md：Markdown 点开是渲染视图，要先切到源码才能改。
// 不改 alice 的设置。只在现搭的真 Cowork 上走（要往 demo 里放软链）。
// 外部目录放在 alice 家目录下、demo 以外，不放 /tmp：员工的 codeg 服务开着 PrivateTmp，
// 它看到的 /tmp 是自己那一份，runner 在 /tmp 建的目录它看不到，软链就成了失效的链接，文件树里展开不了。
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
const writeAsAlice = (path, data) =>
  asAlice(["sh", "-c", 'cat > "$1"', "sh", path], { input: data })

// 文件栏（打开的文件显示在这里）
const filesPane = (page) =>
  page.locator('[data-workspace-pane="files"]').first()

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

test("R2348 编辑器保存不经软链写到工作区外", async ({ page }) => {
  test.skip(
    !COWORK,
    "只在现搭的真 Cowork 上走（要往 demo 里放一个软链，用完删掉）"
  )
  watchPageErrors(page)
  const id = uniq()
  const link = `r2348-${id}`
  const note = "note.txt"
  const original = "hello\n"
  // 工作区外的目录：alice 家目录下、demo 以外（不用 /tmp，原因见文件开头）
  const outside = asAlice([
    "mktemp",
    "-d",
    "/home/cw-alice/r2348-out-XXXXXX",
  ]).trim()
  writeAsAlice(`${outside}/${note}`, original)
  asAlice(["ln", "-s", outside, `${DEMO}/${link}`])
  try {
    await enterWorkspace(page)
    await openProject(page)
    const aux = await auxTab(page, "文件")
    await point(
      `文件树里展开软链目录 ${link}，点开里面的 ${note}`,
      "文件树里打不开软链目录里的文件",
      async () => {
        const linkRow = aux
          .getByRole("treeitem", { name: link, exact: true })
          .first()
        await expect(linkRow).toBeVisible({ timeout: 20_000 })
        await linkRow.click()
        const noteRow = aux
          .getByRole("treeitem", { name: note, exact: true })
          .first()
        await expect(noteRow).toBeVisible({ timeout: 15_000 })
        await noteRow.click()
        await expect(
          filesPane(page).locator(".monaco-editor .view-lines").first()
        ).toBeVisible({ timeout: 20_000 })
      }
    )
    await point(
      "改成 hello changed 后按 Ctrl+S，看到中文说明：文件经软链接指向工作区外，不能在这里保存",
      "编辑器经软链保存到工作区外时没有中文报错",
      async () => {
        await filesPane(page).locator(".monaco-editor .view-lines").click()
        await page.keyboard.press("ControlOrMeta+a")
        await page.keyboard.type("hello changed")
        await page.keyboard.press("ControlOrMeta+s")
        await expect(page.getByText("不能在这里保存").first()).toBeVisible({
          timeout: 15_000,
        })
      }
    )
    await point(
      "工作区外的文件内容没变",
      "编辑器顺着软链把内容写到了工作区外",
      async () => {
        expect(asAlice(["cat", `${outside}/${note}`])).toBe(original)
      }
    )
    await shot(page, "R2348", "save-through-symlink-refused")
  } finally {
    // 关掉开过的文件标签：有未保存改动会问，点「确定」放弃；关不掉不算用例没过
    page.once("dialog", (dialog) => dialog.accept().catch(() => {}))
    const tab = page.getByRole("tab").filter({ hasText: note }).first()
    if (await tab.isVisible().catch(() => false)) {
      await tab.click({ button: "right" }).catch(() => {})
      await page
        .getByRole("menuitem", { name: "关闭", exact: true })
        .first()
        .click({ timeout: 5_000 })
        .catch(() => page.keyboard.press("Escape").catch(() => {}))
    }
    try {
      asAlice(["rm", "-f", `${DEMO}/${link}`])
    } catch {}
    // 只删 mktemp 给的那个目录
    if (/^\/home\/cw-alice\/r2348-out-\w+$/.test(outside)) {
      try {
        asAlice(["rm", "-rf", outside])
      } catch {}
    }
  }
})
