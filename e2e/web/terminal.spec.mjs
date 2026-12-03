// 终端：G3 终端随项目、G5 刷新后终端（stories.md 的 G 节）。
// 文件名排在 p0-* 前面：用例开的终端结束时都关掉（按 terminal_list 前后对比，只关自己开的），G1 看终端面板不受影响；
// G3 另开的项目用完从工作区移除、目录删掉。不改 alice 的设置，不在 demo 里写文件。
import { execFileSync } from "node:child_process"
import {
  test,
  expect,
  E,
  COWORK,
  VERIFY,
  ME,
  point,
  shot,
  enterWorkspace,
  api,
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

// 当前看得见的那个终端（别的项目的、没选中的终端也挂着，但 aria-hidden、visibility: hidden）
const term = (page) =>
  page.getByRole("textbox", { name: "Terminal input" }).last()
const termRows = (page) =>
  page
    .evaluate(
      () =>
        [...document.querySelectorAll(".xterm-rows")]
          .filter((el) => getComputedStyle(el).visibility === "visible")
          .pop()?.innerText || ""
    )
    .catch(() => "")
async function run(page, cmd) {
  await term(page).click()
  await page.keyboard.type(cmd)
  await page.keyboard.press("Enter")
}

// 终端、辅助面板跟着「当前文件夹」走：在侧栏项目上右键「新建会话」，开一个这个项目里的空会话标签页（不发消息就不落库）
async function openProject(page, name = "demo") {
  await page
    .locator("aside")
    .first()
    .getByText(name, { exact: true })
    .first()
    .click({ button: "right" })
  await page.getByRole("menuitem", { name: "新建会话" }).first().click()
}

// 主面板占多大：终端面板收着时是 100（「切换终端」按钮没有 aria-pressed，看不出开关状态）
const mainSize = async (page) =>
  Number(
    (await page
      .locator("#folder-main-workspace-panel")
      .getAttribute("data-panel-size", { timeout: 3_000 })
      .catch(() => "100")) || 100
  )

// 在当前项目里新开一个终端，等它的输入框出来（面板收着先打开；打开时可能自动建一个，再点「新建终端」开一个新的，新开的排在最后、成为当前）
async function newTerminal(page) {
  if ((await mainSize(page)) >= 99)
    await page.getByRole("button", { name: "切换终端" }).first().click()
  await expect.poll(() => mainSize(page), { timeout: 10_000 }).toBeLessThan(99)
  const btn = page.getByRole("button", { name: "新建终端" }).first()
  await expect(btn).toBeEnabled({ timeout: 15_000 })
  // 终端面板刚展开时按钮会被主面板短暂盖住（G1 的 run 125），隔一会儿再点
  await expect(async () => {
    await btn.click({ timeout: 2_000 })
  }).toPass({ timeout: 30_000, intervals: [500, 1000, 2000] })
  await expect(term(page)).toBeAttached({ timeout: 20_000 })
}

// 后端现在有哪些终端（id）；读不到给 null
async function terminalIds(page) {
  try {
    const r = await api(page, ME.url, "terminal_list")
    const list = r.status === 200 ? JSON.parse(r.body) : null
    return Array.isArray(list) ? list.map((t) => t.id) : null
  } catch {
    return null
  }
}
// 关掉用例开始以后新开的终端（不碰原来就有的）；开始前没读到列表就一个都不关，免得把别人的终端关了。关不掉不算用例没过
async function killNewTerminals(page, before) {
  if (!before) return
  for (const id of (await terminalIds(page)) || [])
    if (!before.includes(id))
      await api(page, ME.url, "terminal_kill", { terminalId: id }).catch(
        () => {}
      )
}

test("G3 终端随项目", async ({ page }) => {
  test.skip(!COWORK, "只在现搭的真 Cowork 上走（要另建一个项目目录，用完删掉）")
  watchPageErrors(page)
  const NAME = `p0-g3-${uniq()}`
  const dir = `${WORK}/${NAME}`
  asAlice(
    "sh",
    "-c",
    'mkdir -p "$1" && printf "# p0 g3\\n" > "$1/README.md"',
    "sh",
    dir
  )
  let before = null
  let folderId = 0
  try {
    await enterWorkspace(page)
    before = await terminalIds(page)
    // 另一个项目：接口打开这个目录（等于「打开文件夹」），刷新后出现在侧栏
    const r = await api(page, ME.url, "open_folder", { path: dir })
    expect(r.status, `open_folder 的状态码：${r.body.slice(0, 200)}`).toBe(200)
    try {
      folderId = JSON.parse(r.body).id || 0
    } catch {}
    await page.reload()
    await expect(page.locator("aside").first()).toContainText(NAME, {
      timeout: 30_000,
    })

    await openProject(page)
    await point(
      "在 demo 里新开终端，pwd 是 demo 的目录",
      "新开的终端不在当前项目的目录里",
      async () => {
        await newTerminal(page)
        await run(page, "echo P0PWD=$(pwd)")
        await expect
          .poll(() => termRows(page), { timeout: 15_000 })
          .toContain(`P0PWD=${DEMO}`)
      }
    )
    await point(
      `切到 ${NAME} 再新开终端，pwd 是 ${NAME} 的目录`,
      "切到另一个项目后新开的终端还在原来的项目里",
      async () => {
        await openProject(page, NAME)
        await newTerminal(page)
        await run(page, "echo P0PWD=$(pwd)")
        await expect
          .poll(() => termRows(page), { timeout: 15_000 })
          .toContain(`P0PWD=${dir}`)
        expect(await termRows(page)).not.toContain(`P0PWD=${DEMO}`)
      }
    )
    await shot(page, "G3", "terminal-follows-project")
  } finally {
    await killNewTerminals(page, before)
    if (folderId)
      await api(page, ME.url, "remove_folder_from_workspace", {
        folderId,
      }).catch(() => {})
    try {
      asAlice("rm", "-rf", dir)
    } catch {}
  }
})

test("G5 刷新后终端", async ({ page }) => {
  test.skip(!COWORK && !VERIFY, "只在真 Cowork 和验收机上走")
  watchPageErrors(page)
  const mark = `P0G5-${uniq()}`
  let before = null
  try {
    await enterWorkspace(page)
    before = await terminalIds(page)
    await openProject(page)
    await point(
      "在 demo 里新开终端，记下一个 shell 变量并输出一行标记",
      "新开终端后跑不了命令",
      async () => {
        await newTerminal(page)
        await run(page, `P0G5=${mark}; echo "seen-$P0G5"`)
        await expect
          .poll(() => termRows(page), { timeout: 15_000 })
          .toContain(`seen-${mark}`)
      }
    )
    // 刷新后两种结果都算对（故事 G5 的原话）：A 终端还在——标签还在、刷新前的输出还在、还是原来那个 shell（变量还在）；
    // B 终端里明确写着「终端会话不可用」（已断开）。终端整个不见了、或者显示一个空的新终端都不算
    let kept = false
    await point(
      "刷新页面后，终端还在（刷新前的输出还在）或者终端里明确写着已断开",
      "刷新页面后终端不见了，也没说明已断开",
      async () => {
        await page.reload()
        await expect(page.locator("aside").first()).toContainText("demo", {
          timeout: 30_000,
        })
        // 刷新后当前标签页（没发过消息的空会话）可能没恢复，终端跟着项目走、看不到：再在 demo 里开一个空会话
        if (
          !(await term(page)
            .isVisible()
            .catch(() => false))
        )
          await openProject(page)
        await expect
          .poll(
            async () => {
              const rows = await termRows(page)
              if (rows.includes("终端会话不可用")) return "disconnected"
              if (rows.includes(`seen-${mark}`)) return "kept"
              return ""
            },
            { timeout: 30_000 }
          )
          .not.toBe("")
        kept =
          (await termRows(page)).includes(`seen-${mark}`) &&
          !(await termRows(page)).includes("终端会话不可用")
        test.info().annotations.push({
          type: "p0-note",
          description: kept
            ? "G5：刷新后终端还在（断言的是 A）"
            : "G5：刷新后终端明确显示已断开（断言的是 B）",
        })
      }
    )
    if (kept) {
      await point(
        "刷新后终端还能用，而且是原来那个 shell（刷新前设的变量还在）",
        "刷新后终端看着还在，但跑不了命令或换成了新的 shell",
        async () => {
          await run(page, 'echo "again-$P0G5"')
          await expect
            .poll(() => termRows(page), { timeout: 15_000 })
            .toContain(`again-${mark}`)
        }
      )
    }
    await shot(page, "G5", kept ? "terminal-kept" : "terminal-disconnected")
  } finally {
    await killNewTerminals(page, before)
  }
})
