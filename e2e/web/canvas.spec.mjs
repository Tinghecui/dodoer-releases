// 无限画布：I1 在画布放东西（stories.md 的 I 节）。
// 用例自己新建一个画布，放一个会话、一个文件、一个终端、一条便签，拖动、缩放，用完把整个画布删掉（画布上的终端跟着关）；
// 放上去的会话是用例用接口在 demo 里建的空会话（不发消息），结束时删掉；文件用 demo 里本来就有的 src/app.ts，不在 demo 里写文件。
// 文件名排在 p0-* 前面：不改 alice 的设置，开的终端按 terminal_list 前后对比兜底关掉（G1 看终端面板不受影响）。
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
} from "./lib.mjs"

// 一条没过时 Playwright 换新进程重跑：名字带上时间，免得和重跑前那次撞名
const uniq = () => Date.now().toString(36).slice(-5)
const json = (r) => {
  try {
    return JSON.parse(r.body)
  } catch {
    return null
  }
}

// 终端、文件搜索跟着「当前文件夹」走：在侧栏项目上右键「新建会话」，开一个这个项目里的空会话标签页（不发消息就不落库）
async function openProject(page, name = "demo") {
  await page
    .locator("aside")
    .first()
    .getByText(name, { exact: true })
    .first()
    .click({ button: "right" })
  await page.getByRole("menuitem", { name: "新建会话" }).first().click()
}

// 后端现在有哪些终端（id）；读不到给 null
async function terminalIds(page) {
  const list = json(
    await api(page, ME.url, "terminal_list").catch(() => ({ body: "" }))
  )
  return Array.isArray(list) ? list.map((t) => t.id) : null
}
// 关掉用例开始以后新开的终端（不碰原来就有的）；开始前没读到列表就一个都不关。关不掉不算用例没过
async function killNewTerminals(page, before) {
  if (!before) return
  for (const id of (await terminalIds(page)) || [])
    if (!before.includes(id))
      await api(page, ME.url, "terminal_kill", { terminalId: id }).catch(
        () => {}
      )
}

// 画布底部「画布操作」工具栏里的「添加到画布」菜单，点开后返回菜单本身
async function openAddMenu(page) {
  await page
    .getByRole("toolbar", { name: "画布操作" })
    .getByRole("button", { name: "添加到画布" })
    .click()
  const menu = page.getByRole("menu").last()
  await expect(menu).toBeVisible()
  return menu
}
// 菜单里的二级菜单（会话卡片、文件卡片、终端卡片）：点开后返回二级菜单
async function openSubmenu(page, name) {
  const menu = await openAddMenu(page)
  await menu.getByRole("menuitem", { name, exact: true }).click()
  const sub = page.getByRole("menu").last()
  await expect(sub).toBeVisible()
  return sub
}

const nodes = (page) => page.locator(".react-flow__node")
const box = async (loc) => {
  const b = await loc.boundingBox()
  expect(b, "画布上的元素没有位置和大小").toBeTruthy()
  return b
}

test("I1 在画布放东西", async ({ page }) => {
  test.skip(!COWORK, "只在现搭的真 Cowork 上走（要新建画布和会话，用完删掉）")
  watchPageErrors(page)
  const tag = uniq()
  const BOARD = `P0 I1 画布 ${tag}`
  const TITLE = `P0 I1 会话 ${tag}`
  let convId = 0
  let before = null
  try {
    await enterWorkspace(page)
    before = await terminalIds(page)
    // 要放上画布的会话：接口在 demo 里建一个空会话，刷新后出现在侧栏和画布的会话列表里
    const folders = json(await api(page, ME.url, "list_open_folder_details"))
    const demo = (Array.isArray(folders) ? folders : []).find(
      (f) => f.name === "demo"
    )
    expect(demo, "打开的项目里没有 demo").toBeTruthy()
    const r = await api(page, ME.url, "create_conversation", {
      folderId: demo.id,
      agentType: "claude_code",
      title: TITLE,
    })
    expect(
      r.status,
      `create_conversation 的状态码：${r.body.slice(0, 200)}`
    ).toBe(200)
    convId = Number(r.body)
    await page.reload()
    await expect(page.locator("aside").first()).toContainText(TITLE, {
      timeout: 30_000,
    })
    // 当前文件夹设成 demo：画布的文件搜索、终端卡片都按它找
    await openProject(page)

    await point(
      "侧栏点「无限画布」切到「画布」，新建一个画布后直接打开它",
      "新建画布后没有打开画布",
      async () => {
        // 侧栏导航里的「无限画布」（快捷菜单里同名的是菜单项，不是按钮）
        await page.getByRole("button", { name: "无限画布" }).first().click()
        // 画布页默认是思维导图，切到「画布」那一面
        const tab = page.getByRole("tab", { name: "画布", exact: true })
        await expect(tab).toBeVisible({ timeout: 20_000 })
        if ((await tab.getAttribute("aria-selected")) !== "true")
          await tab.click()
        await page.getByRole("button", { name: "新建画布" }).first().click()
        const d = page.getByRole("dialog").filter({ hasText: "新建画布" })
        await d.getByLabel("名称", { exact: true }).fill(BOARD)
        await d.getByRole("button", { name: "创建", exact: true }).click()
        await expect(d).toHaveCount(0, { timeout: 15_000 })
        await expect(
          page.getByRole("toolbar", { name: "画布操作" })
        ).toBeVisible({ timeout: 20_000 })
        await expect(page.getByText(BOARD).first()).toBeVisible()
      }
    )

    await point(
      "从「添加到画布」放进一个会话、一个文件、一个终端、一条便签，四样都显示在画布上",
      "画布上放进去的会话、文件、终端或便签没显示出来",
      async () => {
        // 会话卡片：按标题搜到用例建的那个会话
        let sub = await openSubmenu(page, "会话卡片")
        await sub.getByPlaceholder("搜索会话…").fill(TITLE)
        await sub.getByRole("menuitem", { name: TITLE }).first().click()
        await expect(
          nodes(page).filter({ hasText: TITLE }).first()
        ).toBeVisible({ timeout: 15_000 })
        // 文件卡片：在 demo 里搜 app.ts（demo 自带的 src/app.ts）
        sub = await openSubmenu(page, "文件卡片")
        const search = sub.getByPlaceholder("在 demo 中搜索…")
        await expect(search, "文件搜索没有落在当前项目 demo 上").toBeVisible()
        await search.fill("app.ts")
        await sub
          .getByRole("menuitem", { name: "app.ts", exact: true })
          .first()
          .click({ timeout: 20_000 })
        const fileNode = nodes(page).filter({ hasText: "app.ts" }).first()
        await expect(fileNode).toBeVisible({ timeout: 15_000 })
        // 文件卡片显示的是文件内容（app.ts 里的 greet）
        await expect(fileNode).toContainText("greet", { timeout: 20_000 })
        // 终端卡片：在 demo 的目录里开一个
        sub = await openSubmenu(page, "终端卡片")
        await sub
          .getByRole("menuitem", { name: "demo", exact: true })
          .first()
          .click()
        const termNode = page.locator(".react-flow__node-terminal").first()
        await expect(termNode).toBeVisible({ timeout: 15_000 })
        await expect(termNode.locator(".xterm").first()).toBeVisible({
          timeout: 20_000,
        })
        // 便签卡片
        const menu = await openAddMenu(page)
        await menu
          .getByRole("menuitem", { name: "便签卡片", exact: true })
          .click()
        const note = page.locator(".react-flow__node-note").first()
        await expect(note).toBeVisible({ timeout: 15_000 })
        await expect(note).toContainText("双击开始编辑")
        // 服务器上这个画布也正好是这四样
        const boards = json(await api(page, ME.url, "canvas_list_boards"))
        const mine = (Array.isArray(boards) ? boards : []).find(
          (b) => b.board?.name === BOARD
        )
        expect(mine, "画布列表里没有用例建的画布").toBeTruthy()
        const snap = json(
          await api(page, ME.url, "canvas_list_nodes", {
            boardId: mine.board.id,
          })
        )
        expect(
          (snap?.nodes || []).map((n) => n.kind).sort(),
          "服务器上画布里的元素"
        ).toEqual(["conversation", "file", "note", "terminal"])
      }
    )

    // 四样都放在视图正中，叠在一起：先「自动整理」铺开、「适应视图」全部看见，再拖便签（整张便签都能拖）
    await page
      .getByRole("toolbar", { name: "画布操作" })
      .getByRole("button", { name: "自动整理" })
      .click()
    await page
      .getByRole("toolbar", { name: "画布操作" })
      .getByRole("button", { name: "适应视图" })
      .click()
    const note = page.locator(".react-flow__node-note").first()

    await point(
      "拖动便签以后，它在画布上的位置变了",
      "画布上的卡片拖不动",
      async () => {
        // 铺开、适应视图有动画，等便签停稳再量
        let a = await box(note)
        await expect
          .poll(
            async () => {
              const b = await box(note)
              const still =
                Math.abs(b.x - a.x) < 1 &&
                Math.abs(b.y - a.y) < 1 &&
                Math.abs(b.width - a.width) < 1
              a = b
              return still
            },
            { timeout: 10_000, intervals: [400] }
          )
          .toBe(true)
        const cx = a.x + a.width / 2
        const cy = a.y + a.height / 2
        await page.mouse.move(cx, cy)
        await page.mouse.down()
        await page.mouse.move(cx + 80, cy + 50, { steps: 5 })
        await page.mouse.move(cx + 160, cy + 100, { steps: 10 })
        await page.mouse.up()
        await expect
          .poll(
            async () => {
              const b = await box(note)
              return Math.round(Math.hypot(b.x - a.x, b.y - a.y))
            },
            { timeout: 10_000 }
          )
          .toBeGreaterThan(60)
      }
    )

    await point(
      "点「放大」以后卡片变大，点「缩小」以后卡片变小",
      "画布缩放以后卡片大小没变",
      async () => {
        const viewport = page.getByRole("toolbar", { name: "视图" })
        const w0 = (await box(note)).width
        await viewport
          .getByRole("button", { name: "放大", exact: true })
          .click()
        await expect
          .poll(async () => (await box(note)).width, { timeout: 10_000 })
          .toBeGreaterThan(w0 * 1.05)
        // 放大的动画停下来再缩小
        await page.waitForTimeout(800)
        const w1 = (await box(note)).width
        await viewport
          .getByRole("button", { name: "缩小", exact: true })
          .click()
        await expect
          .poll(async () => (await box(note)).width, { timeout: 10_000 })
          .toBeLessThan(w1 * 0.95)
      }
    )
    await shot(page, "I1", "canvas-four-kinds")
  } finally {
    // 删掉用例建的画布（按名字找，只删自己的；画布上的终端跟着关），再删会话、关兜底的终端
    const boards = json(
      await api(page, ME.url, "canvas_list_boards").catch(() => ({ body: "" }))
    )
    for (const b of Array.isArray(boards) ? boards : [])
      if (b.board?.name === BOARD)
        await api(page, ME.url, "canvas_delete_board", {
          boardId: b.board.id,
        }).catch(() => {})
    if (convId)
      await api(page, ME.url, "delete_conversation", {
        conversationId: convId,
      }).catch(() => {})
    await killNewTerminals(page, before)
  }
})
