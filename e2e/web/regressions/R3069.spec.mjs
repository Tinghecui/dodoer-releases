// 回归（#3069）：窗口 1024 宽、开着 README.md 文件标签时打开自己的会话，点头部「留言」以后，留言栏硬挤在对话和文件栏之间，
// 对话列只剩约 95px，回复一个字一行；1280 宽时也只剩 238px。修好以后放不下时留言栏盖在对话右侧（浮层），对话列保住正常宽度，
// 和同事的只读视图一样（#2961）。
// 自己造数据：alice 在 demo 里现建一个空会话（不发消息），结束时删掉；开过的 README.md 标签也关掉。
// 1024 宽时整行（对话列 + 留言栏）只有约 380px，量的是「变浮层、对话列占满整行」；1280 宽时整行约 520px，量对话列不少于 400px。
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

// 辅助面板切到「文件」页签，点 README.md，文件栏里出现它的标签；再把辅助面板收起（窄是文件栏造成的）
async function openReadme(page) {
  const aux = page.getByRole("complementary", { name: "辅助面板" })
  const toggle = page.getByRole("button", { name: "切换辅助面板" }).first()
  if (!(await aux.getByRole("tab", { name: "文件" }).count()))
    await toggle.click()
  const tab = aux.getByRole("tab", { name: "文件" })
  await expect(tab).toBeVisible({ timeout: 15_000 })
  if ((await tab.getAttribute("aria-selected")) !== "true") await tab.click()
  await aux
    .getByRole("treeitem", { name: "README.md", exact: true })
    .first()
    .click()
  await expect(
    page
      .getByRole("tab", { selected: true })
      .filter({ hasText: "README.md" })
      .first()
  ).toBeVisible({ timeout: 20_000 })
  await toggle.click()
}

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

// 留言栏所在那一行里，对话列的宽度；留言栏是浮层时也量对话列（它占满这一行）
async function conversationWidth(page) {
  return page.evaluate(() => {
    const aside = Array.from(
      document.querySelectorAll("[data-comments-sidebar]")
    ).find((el) => el.getBoundingClientRect().width > 0)
    const row = aside?.closest("[data-conversation-row]")
    const column = row?.firstElementChild ?? null
    return column ? column.getBoundingClientRect().width : -1
  })
}

// 浮层里留言输入框的正中间那一点，最上面的元素就在留言栏里（没被主输入框等盖住）
async function commentInputOnTop(page) {
  return page.evaluate(() => {
    const aside = Array.from(
      document.querySelectorAll("[data-comments-sidebar]")
    ).find((el) => el.getBoundingClientRect().width > 0)
    const input = aside?.querySelector("textarea")
    if (!input) return false
    const r = input.getBoundingClientRect()
    const top = document.elementFromPoint(
      r.left + r.width / 2,
      r.top + r.height / 2
    )
    return !!top && aside.contains(top)
  })
}

// 留言栏所在那一行和对话列的宽度差：在同一次 evaluate 里一起量（同一时刻的布局）。
// 分两次量时，刚收起的辅助面板还在滑（约 240ms），这一行还在变宽，
// 两次量到的是不同时刻的宽度，会差出十来像素（#3208）。量不到返回一个很大的数（算没过）。
async function rowColumnGap(page) {
  return page.evaluate(() => {
    const aside = Array.from(
      document.querySelectorAll("[data-comments-sidebar]")
    ).find((el) => el.getBoundingClientRect().width > 0)
    const row = aside?.closest("[data-conversation-row]")
    const column = row?.firstElementChild ?? null
    if (!row || !column) return 1e9
    return Math.abs(
      row.getBoundingClientRect().width - column.getBoundingClientRect().width
    )
  })
}

test("R3069 开着文件标签时自己会话的留言栏把对话挤成窄条", async ({ page }) => {
  test.skip(!COWORK, "只在现搭的真 Cowork 上走（要团队功能、要 demo 项目）")
  test.setTimeout(180_000)
  watchPageErrors(page)
  await page.setViewportSize({ width: 1024, height: 768 })
  let id = 0
  try {
    await enterWorkspace(page)
    id = await createSession(page, `R3069 留言浮层 ${Date.now().toString(36)}`)
    await page.reload()

    await point(
      "1024 宽开着 README.md 标签时，在侧栏点开自己的会话",
      "开着文件标签时打不开自己的会话",
      async () => {
        const card = page
          .locator("aside")
          .first()
          .locator(`[data-conversation-id="${id}"]`)
          .first()
        await expect(card).toBeVisible({ timeout: 30_000 })
        await card.click()
        // 先点开 demo 的会话再开文件：辅助面板的「文件」页签跟着当前项目走
        await openReadme(page)
      }
    )

    await point(
      "点头部「留言」以后留言栏盖在对话上（浮层），对话列占满整行、不少于 300px，留言输入框没被主输入框盖住",
      "开着文件标签时自己会话的留言栏把对话挤成窄条",
      async () => {
        const button = page
          .locator("[data-session-comments-button]:visible")
          .first()
        await expect(button).toBeVisible({ timeout: 30_000 })
        if ((await button.getAttribute("aria-pressed")) !== "true")
          await button.click()
        await expect(
          page.locator("[data-comments-sidebar]:visible").first()
        ).toBeVisible({ timeout: 15_000 })
        // 1024 宽开着侧栏和文件栏时整行只有约 380px，放不下留言栏，必须是浮层
        await expect(
          page.locator("[data-comments-sidebar][data-comments-overlay]:visible")
        ).toHaveCount(1, { timeout: 10_000 })
        await expect
          .poll(() => conversationWidth(page), { timeout: 10_000 })
          .toBeGreaterThanOrEqual(300)
        // 同一时刻量行宽和列宽，并等布局稳定（辅助面板滑完）再判
        await expect
          .poll(() => rowColumnGap(page), {
            timeout: 10_000,
            message: "对话列没占满整行（还在被留言栏挤）",
          })
          .toBeLessThanOrEqual(2)
        await expect
          .poll(() => commentInputOnTop(page), { timeout: 10_000 })
          .toBe(true)
      }
    )
    await shot(page, "R3069", "1024-own-comments")

    await point(
      "放大到 1280 宽，对话列仍有 400px 以上的宽度",
      "1280 宽时自己会话的留言栏把对话挤窄",
      async () => {
        await page.setViewportSize({ width: 1280, height: 800 })
        await expect
          .poll(() => conversationWidth(page), { timeout: 10_000 })
          .toBeGreaterThanOrEqual(400)
      }
    )
    await shot(page, "R3069", "1280-own-comments")

    await point(
      "点留言栏的关闭按钮，留言栏收起",
      "自己会话放不下时打开的留言栏关不掉",
      async () => {
        await page
          .locator("[data-comments-sidebar]:visible")
          .first()
          .getByRole("button", { name: "关闭留言", exact: true })
          .click()
        await expect(
          page.locator("[data-comments-sidebar]:visible")
        ).toHaveCount(0, { timeout: 10_000 })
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
