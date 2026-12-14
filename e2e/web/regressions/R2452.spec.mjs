// 回归（#2452）：窗口 1024 宽、旁边开着文件标签时打开同事的只读会话，头部的复制链接、留言、接着做、关闭按钮
// 被挤出对话列、落在文件面板下面点不到，右侧 288px 的留言栏大半被盖住；手机竖屏 360 宽时右侧露出半截留言栏、关闭按钮在屏幕外。
// 用种子里现成的：alice 是「研发组」组长、bob 是组员，bob 有一条导入的回完的会话，alice 从侧栏「团队」打开它进只读视图（和「分享给我」是同一个视图）。
// 不改任何人的数据：开过的 README.md 标签、只读视图结束时关掉。只在现搭的真 Cowork 上走（要种子里的组和 bob 的会话）。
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

// 留言栏要么没有，要么整栏都在只读视图里面、没被盖住
async function commentsNotCut(page, view) {
  const aside = view.locator("[data-comments-sidebar]")
  if (!(await aside.count())) return true
  const [box, outer] = await Promise.all([
    aside.first().boundingBox(),
    view.boundingBox(),
  ])
  if (!box || !outer) return false
  if (box.x < outer.x - 1 || box.x + box.width > outer.x + outer.width + 1)
    return false
  return reachable(aside.first())
}

test("R2452 只读视图留言栏放不下时被截断、关闭按钮被盖住", async ({ page }) => {
  test.skip(
    !COWORK,
    "只在现搭的真 Cowork 上走（要种子里的「研发组」和 bob 的会话）"
  )
  test.setTimeout(180_000)
  watchPageErrors(page)
  await page.setViewportSize({ width: 1024, height: 768 })
  let view = null
  try {
    await enterWorkspace(page)
    await openProject(page)
    await openReadme(page)

    await point(
      "1024 宽开着 README.md 标签时，从「团队」打开 bob 的会话进只读视图",
      "开着文件标签时打不开同事的只读会话",
      async () => {
        view = await openBobSession(page)
      }
    )

    await point(
      "只读视图的关闭按钮在窗口里、没被文件面板盖住，留言栏没出现或整栏都看得到",
      "只读视图留言栏放不下时被截断、关闭按钮被盖住",
      async () => {
        const close = view.getByRole("button", { name: "关闭", exact: true })
        await expect
          .poll(() => reachable(close), { timeout: 10_000 })
          .toBe(true)
        await expect
          .poll(() => commentsNotCut(page, view), { timeout: 10_000 })
          .toBe(true)
      }
    )

    await point(
      "头部的「留言」按钮点得到，点开后留言栏整栏看得到",
      "只读视图在窄窗口里头部的留言按钮被盖住、点不到",
      async () => {
        const button = view.locator("[data-shared-comments-button]").first()
        await expect
          .poll(() => reachable(button), { timeout: 10_000 })
          .toBe(true)
        if ((await button.getAttribute("aria-pressed")) !== "true")
          await button.click()
        await expect(view.locator("[data-comments-sidebar]")).toHaveCount(1, {
          timeout: 10_000,
        })
        await expect
          .poll(() => commentsNotCut(page, view), { timeout: 10_000 })
          .toBe(true)
      }
    )
    await shot(page, "R2452", "1024-with-file-tab")

    await point(
      "手机竖屏 360 宽：右侧没有被截断的留言栏，关闭按钮在屏幕里点得到",
      "手机上只读视图右侧露出半截留言栏、关闭按钮在屏幕外",
      async () => {
        await page.setViewportSize({ width: 360, height: 740 })
        await expect(view.locator("[data-comments-sidebar]")).toHaveCount(0, {
          timeout: 10_000,
        })
        const close = view.getByRole("button", { name: "关闭", exact: true })
        await expect
          .poll(() => reachable(close), { timeout: 10_000 })
          .toBe(true)
      }
    )
    await shot(page, "R2452", "mobile-360")

    await point(
      "点关闭，只读视图收起",
      "只读视图的关闭按钮点了没反应",
      async () => {
        await view.getByRole("button", { name: "关闭", exact: true }).click()
        await expect(page.locator("[data-shared-session-view]")).toHaveCount(
          0,
          { timeout: 10_000 }
        )
      }
    )
  } finally {
    // 收拾：窗口还原、只读视图和 README.md 标签关掉；关不掉不算用例没过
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
