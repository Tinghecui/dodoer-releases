// P0 固定脚本：工作区里不靠 agent 回话的主路径（stories.md 的 G1 H1 H2 E1 B2 B1）。
// 顺序有讲究：G1、H1、H2 在 demo 里做（预置的 2 个未提交改动就是 H1 要看的），新建、打开别的项目（B2、B1）放最后，免得当前项目被换走。
// 会改环境的都收拾回去：H2 的提交事后 git reset --mixed 回去（demo 还是「3 个提交 + 2 个未提交改动」），E1 的任务删掉；
// B1、B2 开的项目留着（测试员的提示词里写了，不要报）。
import { execFileSync } from "node:child_process"
import {
  test,
  expect,
  E,
  COWORK,
  VERIFY,
  BARE,
  ME,
  point,
  shot,
  enterWorkspace,
  api,
  envNote,
} from "./lib.mjs"

const DEMO = E.AIQA_PROJECT_DIR || "/home/cw-alice/work/demo"
const WORK = DEMO.replace(/\/[^/]+$/, "")
// 以 alice 的身份在她的家目录里跑命令（runner 有免密 sudo；只在现搭的环境里用）。裸 codeg-server 的项目就是 runner 自己的，直接跑
const asAlice = (...args) =>
  (BARE
    ? execFileSync(args[0], args.slice(1), { encoding: "utf8" })
    : execFileSync(
        "sudo",
        ["-n", "-u", "cw-alice", "env", "HOME=/home/cw-alice", ...args],
        { encoding: "utf8" }
      )
  ).trim()

const term = (page) =>
  page.getByRole("textbox", { name: "Terminal input" }).last()
const termRows = (page) =>
  page
    .evaluate(
      () => [...document.querySelectorAll(".xterm-rows")].pop()?.innerText || ""
    )
    .catch(() => "")
async function run(page, cmd) {
  await term(page).click()
  await page.keyboard.type(cmd)
  await page.keyboard.press("Enter")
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

// 终端、辅助面板跟着「当前文件夹」走，当前文件夹 = 当前标签页所在的文件夹（tab-store）。刚登录时一个标签页都没开，新建终端是灰的（run 122）。
// 在侧栏 demo 上右键「新建会话」，开一个 demo 里的空会话标签页（不发消息就不落库）
async function openProject(page, name = "demo") {
  await page
    .locator("aside")
    .first()
    .getByText(name, { exact: true })
    .first()
    .click({ button: "right" })
  await page.getByRole("menuitem", { name: "新建会话" }).first().click()
}

// 变更页签：未跟踪的文件（flags.ts）默认收在「本地未跟踪文件」下面（run 124），一层层点开，直到看得见那个文件
async function changesWith(page, file) {
  const aux = await auxTab(page, "变更")
  const target = aux.getByText(file, { exact: true }).first()
  // 列表是异步加载的：没看到就点开一层再看，直到看得见（run 125 一次点早了、什么都没点开）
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

test(
  "G1 新开终端跑命令",
  { tag: ["@smoke-readonly", "@pr"] },
  async ({ page }) => {
    test.skip(
      !COWORK && !VERIFY && !BARE,
      "只在真 Cowork、验收机和 PR 快测上走"
    )
    await enterWorkspace(page)
    await openProject(page)
    await point(
      "新建终端，出现终端输入框",
      "新建终端后没有可输入的终端",
      async () => {
        const btn = page.getByRole("button", { name: "新建终端" }).first()
        // 按主面板占多大判断终端面板开没开：终端面板收成 0 高时，新建终端按钮也算「看得见」，只是被主面板盖着（run 137）。
        // 「切换终端」按钮没有 aria-pressed，看不出开关状态
        const mainSize = async () =>
          Number(
            (await page
              .locator("#folder-main-workspace-panel")
              .getAttribute("data-panel-size", { timeout: 3_000 })
              .catch(() => "100")) || 100
          )
        if ((await mainSize()) >= 99)
          await page.getByRole("button", { name: "切换终端" }).first().click()
        await expect.poll(mainSize, { timeout: 10_000 }).toBeLessThan(99)
        await expect(btn).toBeEnabled({ timeout: 15_000 })
        // 终端面板刚展开、新会话页刚渲染时，按钮会被主面板短暂盖住（run 125：「folder-main-workspace-panel intercepts pointer events」）：隔一会儿再点
        await expect(async () => {
          await btn.click({ timeout: 2_000 })
        }).toPass({ timeout: 30_000, intervals: [500, 1000, 2000] })
        await expect(term(page)).toBeAttached({ timeout: 20_000 })
      }
    )
    await point(
      "跑 pwd 和 echo，输出正确、在项目目录里",
      "终端里跑命令没有正确输出",
      async () => {
        await run(page, "pwd; echo P0-$((6*7))")
        await expect
          .poll(() => termRows(page), { timeout: 15_000 })
          .toContain("P0-42")
        expect(await termRows(page)).toMatch(/\/home\/[^\s]+\/work\//)
      }
    )
    await point(
      "带颜色的输出显示成彩色",
      "终端里彩色输出没有颜色",
      async () => {
        await run(
          page,
          "printf '\\033[31mP0RED\\033[0m \\033[32mP0GREEN\\033[0m\\n'"
        )
        await expect
          .poll(() => termRows(page), { timeout: 15_000 })
          .toContain("P0GREEN")
        const cls = await page.evaluate(() => {
          const rows = [...document.querySelectorAll(".xterm-rows")].pop()
          const span =
            rows &&
            [...rows.querySelectorAll("span")].find(
              (s) => s.textContent === "P0RED"
            )
          return span
            ? `${span.className} ${span.getAttribute("style") || ""}`
            : ""
        })
        expect(cls).toMatch(/xterm-fg-1\b|color/)
      }
    )
    await point(
      "Ctrl+C 能中断正在跑的命令",
      "终端里 Ctrl+C 中断不了命令",
      async () => {
        await run(page, "sleep 30")
        await page.waitForTimeout(1500)
        await page.keyboard.press("Control+c")
        await run(page, "echo P0rc=$?")
        await expect
          .poll(() => termRows(page), { timeout: 15_000 })
          .toContain("P0rc=130")
      }
    )
    await shot(page, "G1", "terminal")
  }
)

test("H1 查看改动", { tag: "@pr" }, async ({ page }) => {
  test.skip(
    !COWORK && !BARE,
    "只在现搭的环境上走（验收机上 demo 的改动是前几轮留下的，不固定）"
  )
  await enterWorkspace(page)
  await openProject(page)
  let aux
  await point(
    "改动面板列出 demo 的两个未提交改动（docs/notes.md、src/flags.ts）",
    "改动面板没列出未提交的改动",
    async () => {
      aux = await auxTab(page, "变更")
      await expect(
        aux.getByText("notes.md", { exact: true }).first()
      ).toBeVisible({ timeout: 20_000 })
      aux = await changesWith(page, "flags.ts")
      await expect(
        aux.getByText("flags.ts", { exact: true }).first()
      ).toBeVisible()
    }
  )
  await point(
    "打开 notes.md 的差异，看得到新加的那一行",
    "改动面板里看不到正确的差异",
    async () => {
      await aux
        .getByText("notes.md", { exact: true })
        .first()
        .click({ button: "right" })
      await page
        .getByRole("menuitem", { name: /查看差异/ })
        .first()
        .click()
      await expect
        .poll(
          () =>
            page
              .evaluate(() =>
                [
                  ...document.querySelectorAll(
                    ".monaco-diff-editor, .monaco-editor"
                  ),
                ]
                  .map((e) => e.innerText)
                  .join("\n")
                  .replace(/\u00a0/g, " ")
              )
              .catch(() => ""),
          { timeout: 20_000 }
        )
        .toContain("Third note (uncommitted).")
    }
  )
  await point(
    "提交窗口里能逐个文件勾选，计数跟着变",
    "提交窗口里不能逐个文件勾选",
    async () => {
      await page.mouse.move(5, 5)
      aux = await changesWith(page, "flags.ts")
      await aux
        .getByText("flags.ts", { exact: true })
        .first()
        .click({ button: "right" })
      const [cw] = await Promise.all([
        page.context().waitForEvent("page", { timeout: 15_000 }),
        page.getByRole("menuitem", { name: "提交代码" }).first().click(),
      ])
      await cw.waitForLoadState()
      // 提交窗口打开后自己还会跳一次地址（run 127：Execution context was destroyed），读不到就当还没出来，接着等
      const count = () =>
        cw
          .evaluate(
            () =>
              document.body.innerText.match(/(\d+) \/ (\d+) 个文件/)?.[0] || ""
          )
          .catch(() => "")
      await expect.poll(count, { timeout: 20_000 }).toMatch(/\d+ \/ 2 个文件/)
      const a = await count()
      await cw
        .getByRole("button", { name: /^(选择|取消选择)：docs\/notes\.md$/ })
        .click()
      await expect.poll(count, { timeout: 5_000 }).not.toBe(a)
      await cw
        .getByRole("button", { name: /^(选择|取消选择)：docs\/notes\.md$/ })
        .click()
      await expect.poll(count, { timeout: 5_000 }).toBe(a)
      await cw.close()
    }
  )
  await shot(page, "H1", "changes")
})

test("H2 提交", async ({ page }) => {
  test.skip(!COWORK, "只在现搭的真 Cowork 上走（要事后在服务器上把提交退回去）")
  const head = asAlice("git", "-C", DEMO, "rev-parse", "HEAD")
  const msg = `P0 H2 提交 ${Date.now().toString(36)}`
  try {
    await enterWorkspace(page)
    await openProject(page)
    const aux = await changesWith(page, "flags.ts")
    await aux
      .getByText("flags.ts", { exact: true })
      .first()
      .click({ button: "right" })
    const [cw] = await Promise.all([
      page.context().waitForEvent("page", { timeout: 15_000 }),
      page.getByRole("menuitem", { name: "提交代码" }).first().click(),
    ])
    await cw.waitForLoadState()
    const box = cw.getByRole("textbox", { name: "输入提交信息..." })
    const go = cw.getByRole("button", { name: /^提交 \(/ })
    await point(
      "提交信息为空或只有空格时「提交」按不了",
      "提交信息为空时还能提交",
      async () => {
        await expect(box).toBeVisible({ timeout: 20_000 })
        await box.fill("")
        await expect(go).toBeDisabled()
        await box.fill("   ")
        await expect(go).toBeDisabled()
      }
    )
    await point("写好提交信息提交成功", "写了提交信息提交不成功", async () => {
      await box.fill(msg)
      await expect(go).toBeEnabled()
      await go.click()
      await expect
        .poll(() => asAlice("git", "-C", DEMO, "log", "-1", "--format=%s"), {
          timeout: 30_000,
        })
        .toBe(msg)
    })
    await point(
      "工作区的提交历史里出现这次提交",
      "提交后历史里看不到这次提交",
      async () => {
        if (!cw.isClosed()) await cw.close()
        await page.reload()
        await expect(page.locator("aside").first()).toContainText("demo", {
          timeout: 30_000,
        })
        if (
          !(await page
            .getByRole("complementary", { name: "辅助面板" })
            .getByRole("tab", { name: "提交" })
            .count())
        )
          await openProject(page)
        const hist = await auxTab(page, "提交")
        await expect(hist.getByText(msg).first()).toBeVisible({
          timeout: 20_000,
        })
      }
    )
    await shot(page, "H2", "history")
  } finally {
    // 退回提交前：改动回到未提交（--mixed，不丢文件），demo 还是测试员提示词里说的样子
    if (asAlice("git", "-C", DEMO, "log", "-1", "--format=%s") === msg)
      asAlice("git", "-C", DEMO, "reset", "-q", "--mixed", head)
  }
})

test("E1 新建任务", async ({ page }) => {
  test.skip(!COWORK, "只在现搭的真 Cowork 上走")
  const title = `P0 E1 任务 ${Date.now().toString(36)}`
  await enterWorkspace(page)
  try {
    const dlg = page.getByRole("dialog")
    await point(
      "待办任务里点「新建任务」出编辑框",
      "待办任务里打不开新建任务",
      async () => {
        await page.getByRole("button", { name: "待办任务" }).first().click()
        await page.getByRole("button", { name: "新建任务" }).first().click()
        await expect(dlg.getByRole("textbox", { name: "标题" })).toBeVisible({
          timeout: 15_000,
        })
      }
    )
    await point(
      "标题只有空格时保存被拦，提示「请输入标题」",
      "新建任务时空标题没有被拦",
      async () => {
        await dlg.getByRole("textbox", { name: "标题" }).fill("   ")
        await dlg.getByRole("button", { name: "保存" }).click()
        await expect(dlg.getByText("请输入标题")).toBeVisible({
          timeout: 5_000,
        })
      }
    )
    await point(
      "填好标题和说明保存，卡片出现在「待办」列",
      "新建的任务没出现在待办列",
      async () => {
        await dlg.getByRole("textbox", { name: "标题" }).fill(title)
        await dlg.getByRole("textbox", { name: "任务描述" }).click()
        await page.keyboard.type("P0 固定脚本建的任务，不要启动。")
        await dlg.getByRole("button", { name: "保存" }).click()
        await expect(dlg).toHaveCount(0, { timeout: 15_000 })
        const todo = page
          .locator("div.flex.min-h-0.flex-col")
          .filter({ has: page.locator("h2", { hasText: /^待办$/ }) })
          .last()
        await expect(todo.getByText(title).first()).toBeVisible({
          timeout: 15_000,
        })
      }
    )
    await point("刷新以后任务还在", "新建的任务刷新后不见了", async () => {
      await page.reload()
      await page.getByRole("button", { name: "待办任务" }).first().click()
      await expect(page.getByText(title).first()).toBeVisible({
        timeout: 20_000,
      })
    })
    await shot(page, "E1", "todo")
  } finally {
    // 删掉这条任务（没启动过，没有 worktree）
    const list = await api(page, ME.url, "work_task_list", { folderId: null })
    let tasks = []
    try {
      tasks = JSON.parse(list.body)
    } catch {}
    for (const t of (Array.isArray(tasks) ? tasks : tasks.tasks || []).filter(
      (t) => t.title === title
    ))
      await api(page, ME.url, "work_task_delete", {
        id: t.id,
        deleteWorktree: false,
        discardUncommitted: false,
      })
  }
})

test("B2 打开已有文件夹", async ({ page }) => {
  test.skip(!COWORK, "只在现搭的真 Cowork 上走")
  const dir = `${WORK}/p0-b2`
  asAlice(
    "sh",
    "-c",
    `mkdir -p '${dir}/src' && printf '# p0\\n' > '${dir}/README.md' && printf 'x\\n' > '${dir}/src/p0.txt'`
  )
  await enterWorkspace(page)
  await point(
    "「打开文件夹」里选中项目根下已有的目录打开",
    "打开已有文件夹失败",
    async () => {
      await page
        .locator("aside")
        .first()
        .getByRole("button", { name: "打开文件夹" })
        .click()
      const d = page.getByRole("dialog").last()
      await d
        .getByRole("button", { name: "p0-b2", exact: true })
        .click({ timeout: 20_000 })
      await d.getByRole("button", { name: "下一步" }).click()
      await page
        .getByRole("dialog")
        .last()
        .getByRole("button", { name: "完成" })
        .click({ timeout: 20_000 })
      await expect(page.getByRole("dialog")).toHaveCount(0, { timeout: 15_000 })
    }
  )
  await point(
    "侧栏记下了这个目录，刷新后还在",
    "打开的文件夹没记进侧栏",
    async () => {
      await expect(
        page.locator(`aside button[title="${dir}"]`).first()
      ).toBeAttached({ timeout: 15_000 })
      await page.reload()
      await expect(
        page.locator(`aside button[title="${dir}"]`).first()
      ).toBeAttached({ timeout: 30_000 })
    }
  )
  await point(
    "文件树里是这个目录的文件（README.md、src）",
    "打开的文件夹文件树不对",
    async () => {
      await page.locator(`aside button[title="${dir}"]`).first().click()
      const aux = await auxTab(page, "文件")
      await expect(
        aux.getByRole("treeitem", { name: "README.md", exact: true })
      ).toBeVisible({ timeout: 20_000 })
      await expect(
        aux.getByRole("treeitem", { name: "src", exact: true })
      ).toBeVisible()
    }
  )
  envNote(
    `alice 的工作区多了一个打开的目录 ${dir}（B2 打开的，里面只有 README.md 和 src/p0.txt）`
  )
  await shot(page, "B2", "opened")
})

test("B1 新建项目", { tag: "@pr" }, async ({ page }) => {
  test.skip(!COWORK && !BARE, "只在现搭的环境上走")
  const NAME = `p0-b1-${Date.now().toString(36).slice(-4)}`
  await enterWorkspace(page)
  const d = page.getByRole("dialog").last()
  const box = d.getByRole("textbox", { name: "项目名称" })
  await point(
    "「打开文件夹」里有新建项目的表单",
    "打开文件夹对话框里没有新建项目",
    async () => {
      await page
        .locator("aside")
        .first()
        .getByRole("button", { name: "打开文件夹" })
        .click()
      await expect(box).toBeVisible({ timeout: 15_000 })
    }
  )
  await point(
    "名字带 / 时就地提示「项目名称不能包含 /」",
    "新建项目时非法名字没有提示",
    async () => {
      await box.fill("a/b")
      await d.getByRole("button", { name: "创建", exact: true }).click()
      await expect(d.getByRole("alert")).toContainText("不能包含", {
        timeout: 10_000,
      })
    }
  )
  await point(
    "重名（demo）时提示已经有这个项目",
    "新建项目重名时没有提示",
    async () => {
      await box.fill("demo")
      await d.getByRole("button", { name: "创建", exact: true }).click()
      await expect(d.getByRole("alert")).toContainText(
        "已经有一个叫 demo 的项目",
        { timeout: 15_000 }
      )
    }
  )
  await point(
    `新建 ${NAME}：建好后出现在侧栏并自动打开`,
    "新建的项目没出现在侧栏或没打开",
    async () => {
      await box.fill(NAME)
      await d.getByRole("button", { name: "创建", exact: true }).click()
      envNote(`alice 的工作区多了一个项目 ${NAME}（B1 新建的空项目）`)
      await page
        .getByRole("dialog")
        .last()
        .getByRole("button", { name: "完成" })
        .click({ timeout: 30_000 })
      await expect(page.getByRole("dialog")).toHaveCount(0, { timeout: 15_000 })
      await expect(page.locator("aside").first()).toContainText(NAME, {
        timeout: 15_000,
      })
      await expect.poll(() => page.title(), { timeout: 15_000 }).toContain(NAME)
    }
  )
  await point(
    "新项目是 git 仓库（main 分支）",
    "新建的项目不是 git 仓库",
    async () => {
      expect(
        asAlice(
          "git",
          "-C",
          `${WORK}/${NAME}`,
          "rev-parse",
          "--abbrev-ref",
          "HEAD"
        )
      ).toBe("main")
    }
  )
  await shot(page, "B1", "created")
})
