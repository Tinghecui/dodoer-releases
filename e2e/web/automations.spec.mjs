// 自动化：F4 停用与删除（stories.md 的 F 节）。只用 alice，只在现搭的真 Cowork 上走。
// 用例从模板新建一个自动化（改成自己的名字），在列表里停用，看列表、详情、筛选都显示停用；再删除，先取消一次确认框、
// 再确认，看它从列表里消失。不等它到点运行（模板的计划是工作日早上，停用以后也不会跑）。
// 文件名排在 p0-* 前面：不改 alice 的设置（页面上的筛选只在这一页有效），自己建的自动化结束时按名字兜底删掉。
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

// 一条没过时 Playwright 换新进程重跑：名字带上时间，免得和重跑前那次撞名；前缀固定，开头和结尾按前缀收拾
const PREFIX = "P0 F4 自动化 "
const uniq = () => Date.now().toString(36).slice(-5)
const json = (r) => {
  try {
    return JSON.parse(r.body)
  } catch {
    return null
  }
}

// 后端的自动化列表（[{ id, name, enabled, … }]）；读不到给空列表
async function automationList(page) {
  const list = json(await api(page, ME.url, "automation_list"))
  return Array.isArray(list) ? list : []
}
const findAutomation = async (page, name) =>
  (await automationList(page)).find((a) => a.name === name) || null
// 删掉名字以这个用例前缀开头的自动化（上一次没收拾掉的、这一次没走完的），不碰别的
async function removeOwn(page) {
  for (const a of await automationList(page))
    if (String(a.name).startsWith(PREFIX))
      await api(page, ME.url, "automation_delete", { id: a.id }).catch(() => {})
}

// 侧栏导航里的「自动化」（有失败没看过时后面带个数字）
async function openAutomations(page) {
  await page
    .getByRole("button", { name: /^自动化(\s*\d+\+?)?$/ })
    .first()
    .click()
  // 没有自动化时整页是模板列表（「自动化日常智能体任务」），有的话顶上有「新建自动化」
  await expect(
    page
      .getByRole("button", { name: "新建自动化", exact: true })
      .or(page.getByText("自动化日常智能体任务", { exact: true }))
      .first()
  ).toBeVisible({ timeout: 30_000 })
}

// 列表里的那一行
const row = (page, name) =>
  page.locator("li").filter({
    has: page.getByText(name, { exact: true }),
  })
// 在那一行上右键，打开和「更多操作」一样的菜单，返回菜单
async function rowMenu(page, name) {
  await row(page, name).first().click({ button: "right" })
  const menu = page.getByRole("menu").last()
  await expect(menu).toBeVisible({ timeout: 10_000 })
  return menu
}
// 工具栏上的状态筛选（显示「全部」「已启用」「已停用」的那个下拉）
async function filterStatus(page, label) {
  await page
    .getByRole("combobox")
    .filter({ hasText: /^(全部|已启用|已停用)$/ })
    .first()
    .click()
  await page.getByRole("option", { name: label, exact: true }).click()
}

test("F4 自动化停用与删除", async ({ page }) => {
  test.skip(
    !COWORK,
    "只在现搭的真 Cowork 上走（会在服务器上新建一个自动化，结束时删掉）"
  )
  watchPageErrors(page)
  const NAME = `${PREFIX}${uniq()}`
  try {
    await enterWorkspace(page)
    // 上一次没收拾掉的（重跑）先删掉
    await removeOwn(page)
    await page.reload()
    await expect(page.locator("aside").first()).toContainText("demo", {
      timeout: 30_000,
    })
    await openAutomations(page)

    await point(
      "自动化页从「代码审查」模板新建一个自动化，改名后点「保存」，列表里出现它，详情顶上的开关是「已启用」",
      "从模板新建自动化后没出现在列表里",
      async () => {
        const fresh = page.getByRole("button", {
          name: "新建自动化",
          exact: true,
        })
        if (await fresh.isVisible().catch(() => false)) await fresh.click()
        // 上次新建到一半的草稿会直接打开编辑器：点「模板」回到模板列表（这会丢掉草稿）
        const back = page.getByRole("button", { name: "模板", exact: true })
        if (await back.isVisible().catch(() => false)) await back.click()
        await page
          .getByRole("button", { name: /^代码审查/ })
          .first()
          .click()
        const nameInput = page.getByRole("textbox", {
          name: "名称",
          exact: true,
        })
        await expect(nameInput).toBeVisible({ timeout: 15_000 })
        await nameInput.fill(NAME)
        const save = page.getByRole("button", { name: "保存", exact: true })
        await expect(save).toBeEnabled({ timeout: 20_000 })
        await save.click()
        await expect(nameInput).toHaveCount(0, { timeout: 30_000 })
        await expect(row(page, NAME)).toHaveCount(1, { timeout: 20_000 })
        await expect(
          page.getByRole("heading", { name: NAME, exact: true })
        ).toBeVisible({ timeout: 20_000 })
        await expect(
          page.getByRole("switch", { name: "已启用", exact: true })
        ).toHaveAttribute("aria-checked", "true")
        const saved = await findAutomation(page, NAME)
        expect(saved, "服务器上的自动化里没有刚建的").toBeTruthy()
        expect(saved.enabled, "刚建的自动化在服务器上不是启用的").toBe(true)
      }
    )

    await point(
      "在列表里那一行的菜单点「停用」：详情的开关变成「已停用」，菜单里换成「启用」，筛选「已停用」时列表里有它、筛选「已启用」时没有，服务器上也是停用",
      "自动化停用后列表没显示停用",
      async () => {
        const menu = await rowMenu(page, NAME)
        await menu.getByRole("menuitem", { name: "停用", exact: true }).click()
        await expect(
          page.getByRole("switch", { name: "已停用", exact: true })
        ).toHaveAttribute("aria-checked", "false", { timeout: 15_000 })
        await expect
          .poll(async () => (await findAutomation(page, NAME))?.enabled, {
            timeout: 15_000,
          })
          .toBe(false)
        const again = await rowMenu(page, NAME)
        await expect(
          again.getByRole("menuitem", { name: "启用", exact: true })
        ).toBeVisible()
        await expect(
          again.getByRole("menuitem", { name: "停用", exact: true })
        ).toHaveCount(0)
        await page.keyboard.press("Escape")
        await expect(again).toHaveCount(0, { timeout: 5_000 })

        await filterStatus(page, "已停用")
        await expect(row(page, NAME)).toHaveCount(1, { timeout: 10_000 })
        await filterStatus(page, "已启用")
        await expect(row(page, NAME)).toHaveCount(0, { timeout: 10_000 })
        await filterStatus(page, "全部")
        await expect(row(page, NAME)).toHaveCount(1, { timeout: 10_000 })
      }
    )
    await shot(page, "F4", "automation-disabled")

    await point(
      "菜单点「删除」先弹「删除此自动化？」确认框，点「取消」后它还在；再删一次点确认框里的「删除」，它从列表里消失，服务器上也没了",
      "删除自动化没有确认或确认后没删掉",
      async () => {
        let menu = await rowMenu(page, NAME)
        await menu.getByRole("menuitem", { name: "删除", exact: true }).click()
        let confirm = page
          .getByRole("alertdialog")
          .filter({ hasText: "删除此自动化？" })
        await expect(confirm).toBeVisible({ timeout: 10_000 })
        await confirm.getByRole("button", { name: "取消", exact: true }).click()
        await expect(confirm).toHaveCount(0, { timeout: 10_000 })
        await expect(row(page, NAME)).toHaveCount(1)
        expect(
          await findAutomation(page, NAME),
          "确认框点了「取消」，服务器上的自动化却没了"
        ).toBeTruthy()

        menu = await rowMenu(page, NAME)
        await menu.getByRole("menuitem", { name: "删除", exact: true }).click()
        confirm = page
          .getByRole("alertdialog")
          .filter({ hasText: "删除此自动化？" })
        await expect(confirm).toBeVisible({ timeout: 10_000 })
        await confirm.getByRole("button", { name: "删除", exact: true }).click()
        await expect(confirm).toHaveCount(0, { timeout: 10_000 })
        await expect(row(page, NAME)).toHaveCount(0, { timeout: 20_000 })
        await expect
          .poll(async () => !!(await findAutomation(page, NAME)), {
            timeout: 15_000,
          })
          .toBe(false)
      }
    )
    await shot(page, "F4", "automation-deleted")
  } finally {
    // 没走完时兜底：只删这个用例建的（名字带固定前缀），不碰别的自动化
    await removeOwn(page).catch(() => {})
  }
})
