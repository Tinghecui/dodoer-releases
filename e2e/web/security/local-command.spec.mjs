// 安全：服务器下发的「在本机运行」命令（#2306）。
// 桌面版远程窗口里，没确认过的、或者服务器改过原文的本机命令，要先弹系统确认框（Rust 那一侧，单元测试覆盖）；
// 系统弹框在网页里跑不到，这里查网页版这一侧：本机命令仍然只提示「仅在桌面应用中可用」，服务器改了原文以后也一样，命令从不在服务器上执行。
// 用例自己用接口在 demo 里建一条本机命令，用完删掉；标记文件放在 /tmp，用完删掉。不改 alice 的设置。
import { existsSync, rmSync } from "node:fs"
import {
  test,
  expect,
  COWORK,
  ME,
  point,
  shot,
  enterWorkspace,
  api,
  watchPageErrors,
} from "../lib.mjs"

// 一条没过时 Playwright 换新进程重跑：名字带上时间，免得和重跑前那次撞名
const uniq = () => Date.now().toString(36).slice(-5)

// 终端、命令菜单跟着「当前文件夹」走：在侧栏项目上右键「新建会话」，开一个这个项目里的空会话标签页（不发消息就不落库）
async function openProject(page, name = "demo") {
  await page
    .locator("aside")
    .first()
    .getByText(name, { exact: true })
    .first()
    .click({ button: "right" })
  await page.getByRole("menuitem", { name: "新建会话" }).first().click()
}

// 主面板占多大：终端面板收着时是 100
const mainSize = async (page) =>
  Number(
    (await page
      .locator("#folder-main-workspace-panel")
      .getAttribute("data-panel-size", { timeout: 3_000 })
      .catch(() => "100")) || 100
  )

// 打开终端面板，从终端栏的「运行命令」菜单里点名字是 `name` 的那条
async function runFromMenu(page, name) {
  if ((await mainSize(page)) >= 99)
    await page.getByRole("button", { name: "切换终端" }).first().click()
  await expect.poll(() => mainSize(page), { timeout: 10_000 }).toBeLessThan(99)
  const item = page.getByRole("menuitem").filter({ hasText: name }).first()
  // 终端面板刚展开时按钮会被主面板短暂盖住，隔一会儿再点
  await expect(async () => {
    if (!(await item.isVisible().catch(() => false)))
      await page
        .getByRole("button", { name: "运行命令" })
        .first()
        .click({ timeout: 2_000 })
    await item.click({ timeout: 2_000 })
  }).toPass({ timeout: 30_000, intervals: [500, 1000, 2000] })
}

const desktopOnly = (page) =>
  page.getByText(/本地命令仅在桌面应用中可用/).first()

test("S12 服务器改了本机命令要重新确认", async ({ page }) => {
  test.skip(
    !COWORK,
    "只在现搭的真 Cowork 上走（要在 demo 里建一条命令，并在服务器那台机器上查标记文件）"
  )
  watchPageErrors(page)
  const NAME = `p0-s12-${uniq()}`
  const first = `/tmp/${NAME}-a`
  const changed = `/tmp/${NAME}-b`
  let commandId = 0
  try {
    await enterWorkspace(page)
    await point(
      "用接口在 demo 里建一条「在本机运行」的命令",
      "建不了「在本机运行」的命令",
      async () => {
        let folders = []
        try {
          folders = JSON.parse(
            (await api(page, ME.url, "list_open_folder_details")).body
          )
        } catch {}
        const demo = (Array.isArray(folders) ? folders : []).find(
          (f) => f.name === "demo"
        )
        expect(demo, "打开的项目里没有 demo").toBeTruthy()
        const r = await api(page, ME.url, "create_folder_command", {
          folderId: demo.id,
          name: NAME,
          command: `touch ${first}`,
          runLocal: true,
        })
        expect(
          r.status,
          `create_folder_command 的状态码：${r.body.slice(0, 200)}`
        ).toBe(200)
        commandId = JSON.parse(r.body).id || 0
        expect(commandId, "没拿到新命令的编号").toBeTruthy()
      }
    )

    await page.reload()
    await openProject(page)
    await point(
      "网页版里点这条本机命令，提示仅在桌面应用中可用，服务器上没有执行",
      "网页版里点「在本机运行」的命令，没有提示仅桌面版可用，或者命令在服务器上执行了",
      async () => {
        await runFromMenu(page, NAME)
        await expect(desktopOnly(page)).toBeVisible({ timeout: 10_000 })
        // 给它一点时间：真执行了的话 touch 早就写出来了
        await page.waitForTimeout(2_000)
        expect(existsSync(first), `${first} 被建出来了`).toBe(false)
      }
    )

    await point(
      "服务器把命令原文改掉以后再点，还是只提示仅在桌面应用中可用，改过的命令也没有在服务器上执行",
      "服务器改了本机命令的原文以后，网页版点它会在服务器上执行",
      async () => {
        const r = await api(page, ME.url, "update_folder_command", {
          id: commandId,
          command: `touch ${changed}`,
          includeLocal: true,
        })
        expect(
          r.status,
          `update_folder_command 的状态码：${r.body.slice(0, 200)}`
        ).toBe(200)
        await page.reload()
        await openProject(page)
        await runFromMenu(page, NAME)
        await expect(desktopOnly(page)).toBeVisible({ timeout: 10_000 })
        await page.waitForTimeout(2_000)
        expect(existsSync(changed), `${changed} 被建出来了`).toBe(false)
        expect(existsSync(first), `${first} 被建出来了`).toBe(false)
        await shot(page, "S12", "本机命令仅桌面版可用")
      }
    )
  } finally {
    if (commandId)
      await api(page, ME.url, "delete_folder_command", {
        id: commandId,
      }).catch(() => {})
    for (const f of [first, changed]) rmSync(f, { force: true })
  }
})
