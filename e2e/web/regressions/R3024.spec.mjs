// 回归（#3024）：窗口 1024 宽、旁边开着文件标签时打开同事的只读会话，点头部「留言」，留言栏成了盖在对话右侧的浮层，
// 正好盖住对话列底部写留言的框和「发送」按钮，点「回复」后光标进了看不见的框，留言发不出去。
// 修好以后浮层自己带输入框：在浮层里写、点「发送」，留言出现在浮层里。
// 走法和 R2961 一样。造的数据（发出去的一条留言和它的回复）结束时删掉；README.md 标签、只读视图结束时关掉。
import {
  test,
  expect,
  COWORK,
  point,
  shot,
  enterWorkspace,
  watchPageErrors,
} from "../lib.mjs"

// 终端、辅助面板跟着「当前文件夹」走：先在侧栏 demo 上右键「新建会话」开一个 demo 里的空会话标签页（不发消息就不落库）
async function openProject(page, name = "demo") {
  await page
    .locator("aside")
    .first()
    .getByText(name, { exact: true })
    .first()
    .click({ button: "right" })
  await page.getByRole("menuitem", { name: "新建会话" }).first().click()
}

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

// 侧栏切到「团队」，组选到「研发组」，展开 bob，点他的第一条会话进只读视图
async function openBobSession(page) {
  await page.locator('[data-team-scope="team"]').first().click()
  const list = page.locator("[data-team-members-list]").first()
  await expect(list).toBeVisible({ timeout: 30_000 })
  const select = list.locator("[data-team-group-select]")
  if (await select.count()) await select.selectOption({ label: "研发组" })
  const bob = list.locator('[data-team-member="bob"]')
  const row = bob.locator("[data-team-member-row]")
  await expect(row).toBeVisible({ timeout: 30_000 })
  if ((await row.getAttribute("aria-expanded")) !== "true") await row.click()
  await bob.locator("[data-team-session]").first().click()
  const view = page.locator("[data-shared-session-view]").first()
  await expect(view).toBeVisible({ timeout: 30_000 })
  return view
}

// 元素在窗口里，而且它中心那一点最上面的就是它自己（没被文件面板之类盖住）
async function reachable(locator) {
  return locator.evaluate((el) => {
    const r = el.getBoundingClientRect()
    if (r.width <= 0 || r.height <= 0) return false
    if (r.left < 0 || r.top < 0) return false
    if (r.right > window.innerWidth || r.bottom > window.innerHeight)
      return false
    const hit = document.elementFromPoint(
      r.left + r.width / 2,
      r.top + r.height / 2
    )
    return hit !== null && (hit === el || el.contains(hit))
  })
}

test("R3024 留言浮层盖住发送按钮，浮层开着发不了留言", async ({ page }) => {
  test.skip(
    !COWORK,
    "只在现搭的真 Cowork 上走（要种子里的「研发组」和 bob 的会话）"
  )
  test.setTimeout(180_000)
  watchPageErrors(page)
  await page.setViewportSize({ width: 1024, height: 768 })
  const stamp = Date.now().toString(36)
  const note = `R3024 留言 ${stamp}`
  const reply = `R3024 回复 ${stamp}`
  let view = null
  try {
    await enterWorkspace(page)
    await openProject(page)
    await openReadme(page)
    view = await openBobSession(page)

    await point(
      "1024 宽点头部「留言」，整个视图只有一个留言输入框，输入框看得到、点得到",
      "留言浮层盖住留言输入框，浮层开着发不了留言",
      async () => {
        const button = view.locator("[data-shared-comments-button]").first()
        await expect
          .poll(() => reachable(button), { timeout: 10_000 })
          .toBe(true)
        if ((await button.getAttribute("aria-pressed")) !== "true")
          await button.click()
        const aside = view.locator("[data-comments-sidebar]")
        await expect(aside).toHaveCount(1, { timeout: 10_000 })
        // 整个视图只有一个留言输入框，并排时在对话列底部、浮层时在浮层里，都得点得到
        await expect(view.locator("[data-comment-composer]")).toHaveCount(1)
        const composer = view.locator("[data-comment-composer]").first()
        await expect
          .poll(() => reachable(composer.locator("textarea").first()), {
            timeout: 10_000,
          })
          .toBe(true)
      }
    )

    await point(
      "在输入框里写一句，「发送」看得到、点得到，点了留言出现在留言栏里",
      "留言浮层盖住发送按钮，浮层开着发不了留言",
      async () => {
        const composer = view.locator("[data-comment-composer]").first()
        await composer.locator("textarea").first().fill(note)
        // 输入框为空时「发送」是禁用的（禁用按钮不接点击，命中检测会穿透到父级），所以先填字再查它点不点得到
        const send = composer.getByRole("button", { name: "发送", exact: true })
        await expect.poll(() => reachable(send), { timeout: 10_000 }).toBe(true)
        await send.click()
        await expect(
          view.locator("[data-comments-sidebar] [data-comment-body]", {
            hasText: note,
          })
        ).toHaveCount(1, { timeout: 15_000 })
      }
    )

    await point(
      "点这条留言下的「回复」，在输入框里写一句点「发送」，回复出现在留言栏里",
      "留言浮层里点「回复」以后回复发不出去",
      async () => {
        const item = view
          .locator("[data-comments-sidebar] [data-comment-id]")
          .filter({ hasText: note })
          .first()
        await item.getByRole("button", { name: "回复", exact: true }).click()
        const composer = view.locator("[data-comment-composer]").first()
        const input = composer.locator("textarea").first()
        await expect
          .poll(() => reachable(input), { timeout: 10_000 })
          .toBe(true)
        await input.fill(reply)
        const send = composer.getByRole("button", { name: "发送", exact: true })
        await expect.poll(() => reachable(send), { timeout: 10_000 }).toBe(true)
        await send.click()
        await expect(
          view.locator("[data-comments-sidebar] [data-comment-body]", {
            hasText: reply,
          })
        ).toHaveCount(1, { timeout: 15_000 })
      }
    )
    await shot(page, "R3024", "1024-reply-sent")
  } finally {
    // 收拾：先删回复再删留言，再还原窗口、关掉只读视图和 README.md 标签；做不到不算用例没过
    for (const text of [reply, note]) {
      const item = page
        .locator("[data-comments-sidebar] [data-comment-id]")
        .filter({
          has: page.locator("[data-comment-body]", { hasText: text }),
        })
        .last()
      if (await item.count().catch(() => 0))
        await item
          .getByRole("button", { name: "删除", exact: true })
          .first()
          .click({ timeout: 5_000 })
          .catch(() => {})
    }
    await page.setViewportSize({ width: 1280, height: 800 }).catch(() => {})
    const close = page
      .locator("[data-shared-session-view]")
      .getByRole("button", { name: "关闭", exact: true })
    if (await close.count().catch(() => 0))
      await close
        .first()
        .click()
        .catch(() => {})
    const tab = page.getByRole("tab").filter({ hasText: "README.md" }).first()
    if (await tab.isVisible().catch(() => false)) {
      await tab.click({ button: "right" }).catch(() => {})
      await page
        .getByRole("menuitem", { name: "关闭", exact: true })
        .first()
        .click({ timeout: 5_000 })
        .catch(() => page.keyboard.press("Escape"))
    }
  }
})
