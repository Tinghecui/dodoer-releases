// R1307 回归：从已有会话按 Ctrl+T、点侧栏顶部「新建会话」以后，新草稿的输入框要自动拿到光标，
// 接着打的字进输入框（#1307：接键框先撤、输入框那一帧拿不到焦点，光标掉到页面上）。
// 只开空会话标签页，不发消息（不落库）；打进去的字用完清掉，免得留下草稿。
import { test, expect, point, shot, enterWorkspace } from "../lib.mjs"

// 当前焦点是不是在某个会话输入框（Tiptap 的 contenteditable）里，顺带拿它的字
const activeComposer = (page) =>
  page.evaluate(() => {
    const el = document.activeElement
    const box = el && el.closest ? el.closest('[contenteditable="true"]') : null
    return box && box.getAttribute("role") === "textbox"
      ? { ok: true, text: box.textContent || "" }
      : { ok: false, tag: el ? el.tagName : "" }
  })

// 把焦点从输入框挪走：点一下消息区（会话区里输入框以外的地方），点不到就直接让焦点离开
async function clickAwayFromComposer(page) {
  const main = page.locator("main").first()
  const box = await main.boundingBox().catch(() => null)
  if (box) await page.mouse.click(box.x + box.width / 2, box.y + 40)
  await page.evaluate(() => {
    const el = document.activeElement
    if (el && el.closest && el.closest('[contenteditable="true"]')) el.blur()
  })
}

// 清掉刚打进输入框的字（不留草稿）
async function clearComposer(page) {
  await page.keyboard.press("ControlOrMeta+a")
  await page.keyboard.press("Backspace")
}

test("R1307 新建会话后输入框不再自动获得光标", async ({ page }) => {
  await enterWorkspace(page)

  // 先在 demo 里开一个会话标签页（右键「新建会话」），当作「已有会话」
  await page
    .locator("aside")
    .first()
    .getByText("demo", { exact: true })
    .first()
    .click({ button: "right" })
  await page.getByRole("menuitem", { name: "新建会话" }).first().click()
  await expect(
    page.locator('[contenteditable="true"][role="textbox"]').first()
  ).toBeVisible({ timeout: 30_000 })
  await clickAwayFromComposer(page)

  await point(
    "按 Ctrl+T 等 1 秒，光标在新会话的输入框里，直接打的 late 进了输入框｜按 Ctrl+T 新建会话后输入框没有光标，打的字没进输入框",
    async () => {
      await page.keyboard.press("ControlOrMeta+t")
      await page.waitForTimeout(1000)
      await expect
        .poll(async () => (await activeComposer(page)).ok, { timeout: 5_000 })
        .toBe(true)
      await page.keyboard.type("late")
      await expect
        .poll(async () => (await activeComposer(page)).text, {
          timeout: 5_000,
        })
        .toContain("late")
      await shot(page, "R1307", "ctrl-t-focus")
      await clearComposer(page)
    }
  )

  await clickAwayFromComposer(page)

  await point(
    "点侧栏顶部「新建会话」等 1 秒，光标在新会话的输入框里，直接打的 late 进了输入框｜点侧栏「新建会话」后输入框没有光标，打的字没进输入框",
    async () => {
      await page
        .locator("aside")
        .first()
        .getByRole("button", { name: /^新建会话/ })
        .first()
        .click()
      await page.waitForTimeout(1000)
      await expect
        .poll(async () => (await activeComposer(page)).ok, { timeout: 5_000 })
        .toBe(true)
      await page.keyboard.type("late")
      await expect
        .poll(async () => (await activeComposer(page)).text, {
          timeout: 5_000,
        })
        .toContain("late")
      await shot(page, "R1307", "sidebar-new-focus")
      await clearComposer(page)
    }
  )
})
