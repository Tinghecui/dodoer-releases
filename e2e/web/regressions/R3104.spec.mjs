// 回归（#3104）：窗口 1024×768、左侧栏展开，在辅助面板「文件」里点 README.md 打开文件标签以后，侧栏、对话、
// README 标签、辅助面板四栏并排，对话列只剩约 234px，回复一个字一行。修好以后对话列不到 420px 时先收起辅助面板，
// 还不够再让文件列让出宽度；文件标签都关掉后，收起的辅助面板自动打开回来。
// 自己造数据：alice 在 demo 里现建一个空会话（不发消息），结束时删掉；开过的 README.md 标签也关掉。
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

// 在 demo 里建一个空会话，返回会话号（数字）
async function createSession(page, title) {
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
  const id = Number(r.body)
  expect(Number.isSafeInteger(id) && id > 0, `会话号：${r.body}`).toBe(true)
  return id
}

// 对话列（工作区里对话那一格）显示出来的宽度；找不到是 -1
async function conversationWidth(page) {
  return page.evaluate(() => {
    const pane = Array.from(
      document.querySelectorAll('[data-workspace-pane="conversation"]')
    ).find((el) => el.getBoundingClientRect().width > 0)
    return pane ? pane.getBoundingClientRect().width : -1
  })
}

function auxPanel(page) {
  return page.getByRole("complementary", { name: "辅助面板" })
}

test("R3104 1024 宽开文件标签和辅助面板时对话列挤成一字一行", async ({
  page,
}) => {
  test.skip(!COWORK, "只在现搭的真 Cowork 上走（要 demo 项目）")
  test.setTimeout(180_000)
  watchPageErrors(page)
  await page.setViewportSize({ width: 1024, height: 768 })
  let id = 0
  try {
    await enterWorkspace(page)
    id = await createSession(page, `R3104 对话让位 ${Date.now().toString(36)}`)
    await page.reload()

    await point(
      "1024 宽时在侧栏点开会话，打开辅助面板的「文件」页签",
      "1024 宽时打不开会话或辅助面板的文件页签",
      async () => {
        const card = page
          .locator("aside")
          .first()
          .locator(`[data-conversation-id="${id}"]`)
          .first()
        await expect(card).toBeVisible({ timeout: 30_000 })
        await card.click()
        const toggle = page
          .getByRole("button", { name: "切换辅助面板" })
          .first()
        if (!(await auxPanel(page).getByRole("tab", { name: "文件" }).count()))
          await toggle.click()
        const tab = auxPanel(page).getByRole("tab", { name: "文件" })
        await expect(tab).toBeVisible({ timeout: 15_000 })
        if ((await tab.getAttribute("aria-selected")) !== "true")
          await tab.click()
      }
    )

    await point(
      "在文件树里点 README.md 以后，辅助面板自动收起，对话列不少于 400px",
      "1024 宽开文件标签和辅助面板时对话列挤成一字一行",
      async () => {
        await auxPanel(page)
          .getByRole("treeitem", { name: "README.md", exact: true })
          .first()
          .click()
        await expect(
          page
            .getByRole("tab", { selected: true })
            .filter({ hasText: "README.md" })
            .first()
        ).toBeVisible({ timeout: 20_000 })
        await expect(auxPanel(page)).toHaveCount(0, { timeout: 10_000 })
        await expect
          .poll(() => conversationWidth(page), { timeout: 10_000 })
          .toBeGreaterThanOrEqual(400)
      }
    )
    await shot(page, "R3104", "1024-readme-tab")

    await point(
      "关掉 README.md 标签以后，辅助面板自动打开回来",
      "关掉文件标签后自动收起的辅助面板没有回来",
      async () => {
        const tab = page
          .getByRole("tab")
          .filter({ hasText: "README.md" })
          .first()
        await tab.click({ button: "right" })
        await page
          .getByRole("menuitem", { name: "关闭", exact: true })
          .first()
          .click()
        await expect(
          page.getByRole("tab").filter({ hasText: "README.md" })
        ).toHaveCount(0, { timeout: 10_000 })
        await expect(auxPanel(page)).toBeVisible({ timeout: 10_000 })
      }
    )
  } finally {
    // 收拾：窗口还原、README.md 标签关掉、会话删掉；收拾不掉不算用例没过
    await page.setViewportSize({ width: 1280, height: 800 }).catch(() => {})
    const tab = page.getByRole("tab").filter({ hasText: "README.md" }).first()
    if (await tab.isVisible().catch(() => false)) {
      await tab.click({ button: "right" }).catch(() => {})
      await page
        .getByRole("menuitem", { name: "关闭", exact: true })
        .first()
        .click({ timeout: 5_000 })
        .catch(() => page.keyboard.press("Escape"))
    }
    if (id)
      await api(page, ME.url, "delete_conversation", {
        conversationId: id,
      }).catch(() => {})
  }
})
