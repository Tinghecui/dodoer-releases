// 全站：控制台干净（O8）、同一会话开两个页面互相同步（O3）。
// 文件名排在 p0-* 前面：只动自己造的东西（O3 建的会话用完删掉），不改 alice 的设置、不在 demo 里写文件、不开终端。
import {
  test,
  expect,
  COWORK,
  VERIFY,
  ME,
  PORTAL,
  point,
  shot,
  enterWorkspace,
  api,
  watchPageErrors,
  pageErrorsByPage,
} from "./lib.mjs"

// 一条没过时 Playwright 换新进程重跑，模块会重新求值：名字取这一轮的种子，再加时间免得和重跑前那次撞名
const SEED = process.env.P0_SEED || "local"

test("O8 控制台干净", async ({ page }) => {
  test.skip(!COWORK && !VERIFY, "只在真 Cowork 和验收机上走")
  const errors = watchPageErrors(page)
  await enterWorkspace(page)
  await point(
    "走一遍工作区、设置、门户的主要页面，没有未捕获的页面异常",
    "页面上有未捕获的异常",
    async () => {
      const pages = [
        "/workspace",
        "/settings/appearance",
        "/settings/terminal",
        "/settings/data",
        "/settings/agents",
        "/settings/agents?tab=providers",
        // 模型供应商的旧地址，跳到上面那一页
        "/settings/model-providers",
        "/settings/logs",
        "/settings/web-service",
      ].map((p) => `${ME.url}${p}`)
      // 门户上员工自己的页面（我的账户、我的会话、分享给我的）
      if (PORTAL)
        pages.push(
          ...["/me", "/my/sessions", "/my/shared"].map((p) => `${PORTAL}${p}`)
        )
      for (const url of pages) {
        await page.goto(url)
        await page
          .waitForLoadState("networkidle", { timeout: 15_000 })
          .catch(() => {})
        // 有的异常在渲染完、请求回来之后才抛，多等一会儿
        await page.waitForTimeout(1_000)
      }
      expect(
        errors,
        `有未捕获的异常（按页面）：${pageErrorsByPage(errors)}`
      ).toEqual([])
    }
  )
  await shot(page, "O8", "clean")
})

test("O3 并发两个标签页", async ({ page }) => {
  test.skip(
    !COWORK,
    "只在现搭的真 Cowork 上走（要在 demo 里建一个会话，用完删掉）"
  )
  watchPageErrors(page)
  const title = `P0 O3 会话 ${SEED}-${Date.now().toString(36)}`
  const renamed = `${title} 改名`
  let id = 0
  let other
  await enterWorkspace(page)
  try {
    await point(
      "在 demo 里建一个会话，两个页面的侧栏里都看得到并打开它",
      "新建的会话没出现在侧栏",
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
        const r = await api(page, ME.url, "create_conversation", {
          folderId: demo.id,
          agentType: "claude_code",
          title,
        })
        expect(
          r.status,
          `create_conversation 的状态码：${r.body.slice(0, 200)}`
        ).toBe(200)
        id = Number(r.body)
        other = await page.context().newPage()
        await other.goto(`${ME.url}/workspace`)
        for (const p of [page, other]) {
          const card = p
            .locator("aside")
            .first()
            .getByText(title, { exact: true })
            .first()
          await expect(card).toBeVisible({ timeout: 30_000 })
          await card.click()
        }
      }
    )
    await point(
      "在第一个页面把会话改名，第二个页面不刷新就显示新名字",
      "一个页面改了会话名，另一个页面不刷新看不到",
      async () => {
        await page.bringToFront()
        await page
          .locator("aside")
          .first()
          .getByText(title, { exact: true })
          .first()
          .click({ button: "right" })
        await page.getByRole("menuitem", { name: "重命名" }).first().click()
        const d = page.getByRole("dialog").filter({ hasText: "重命名会话" })
        await d.getByRole("textbox").fill(renamed)
        await d.getByRole("button", { name: "保存" }).click()
        await expect(d).toHaveCount(0, { timeout: 10_000 })
        await expect(
          page
            .locator("aside")
            .first()
            .getByText(renamed, { exact: true })
            .first()
        ).toBeVisible({ timeout: 15_000 })
        await other.bringToFront()
        await expect(
          other
            .locator("aside")
            .first()
            .getByText(renamed, { exact: true })
            .first()
        ).toBeVisible({ timeout: 20_000 })
      }
    )
    await point(
      "两个页面都没有被另一个改回旧名字，刷新后还是新名字",
      "两个页面同步会话名后互相覆盖",
      async () => {
        // 第二个页面收到更新后不能把旧名字写回去：等一会儿再看两边和服务器上的名字
        await page.waitForTimeout(3_000)
        let list = []
        try {
          list = JSON.parse(
            (
              await api(page, ME.url, "list_all_conversations", {
                search: title,
              })
            ).body
          )
        } catch {}
        const row = (
          Array.isArray(list) ? list : list.conversations || list.items || []
        ).find((c) => c.id === id)
        expect(row?.title, "服务器上的会话名").toBe(renamed)
        await other.reload()
        await expect(
          other
            .locator("aside")
            .first()
            .getByText(renamed, { exact: true })
            .first()
        ).toBeVisible({ timeout: 30_000 })
        await expect(
          page
            .locator("aside")
            .first()
            .getByText(renamed, { exact: true })
            .first()
        ).toBeVisible()
      }
    )
    await shot(other, "O3", "synced")
  } finally {
    if (other && !other.isClosed()) await other.close().catch(() => {})
    if (id)
      await api(page, ME.url, "delete_conversation", { conversationId: id })
  }
})
