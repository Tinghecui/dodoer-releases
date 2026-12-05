// R2450：新建会话打一句回车、紧接着接着打字，刚打的字闪一下就没了，焦点掉到页面上（#2450）。
// 按 issue 的复测步骤：按 Ctrl+T，打一句回车，紧接着打 def，等 2 秒，def 还在输入框里、焦点也还在输入框。
// 第一条会发出去（建了会话）：只在现搭的真 Cowork 上走，结束时清空输入框、按标题找到这个会话删掉。
// 智能体回不回话都不影响：没连上时消息进排队区，会话照样当场建，首屏照样换成会话的输入框。
import {
  test,
  expect,
  COWORK,
  ME,
  point,
  shot,
  api,
  enterWorkspace,
  watchPageErrors,
} from "../lib.mjs"

// 一条没过时 Playwright 换新进程重跑：标题带上种子和时间，免得和重跑前那次撞名
const SEED = process.env.P0_SEED || "local"
const uniq = () => `${SEED}-${Date.now().toString(36)}`.replace(/[^\w-]/g, "")

// 当前拿着焦点的输入框
const focusedComposer = (page) => page.locator('[role="textbox"]:focus')

// 按标题找到这次建的会话，删掉
async function deleteByTitle(page, title) {
  let list = []
  try {
    list = JSON.parse(
      (await api(page, ME.url, "list_all_conversations", { search: title }))
        .body
    )
  } catch {}
  const rows = Array.isArray(list)
    ? list
    : list.conversations || list.items || []
  for (const row of rows) {
    if (typeof row?.title === "string" && row.title.includes(title))
      await api(page, ME.url, "delete_conversation", {
        conversationId: row.id,
      })
  }
}

test("R2450 新建会话回车后接着打的字留在输入框里", async ({ page }) => {
  test.skip(!COWORK, "只在现搭的真 Cowork 上走（会发出一条消息、建一个会话）")
  watchPageErrors(page)
  const first = `r2450-${uniq()}`
  try {
    await enterWorkspace(page)

    await point(
      "按 Ctrl+T 打一句回车、紧接着打 def，2 秒后 def 还在拿着焦点的输入框里",
      "新建会话回车后接着打的字消失，焦点掉到页面上",
      async () => {
        // 先点一下页面空白处，焦点不在任何输入框里
        await page
          .locator("main")
          .first()
          .click({ position: { x: 5, y: 5 } })
        await page.keyboard.press("Control+t")
        await expect(focusedComposer(page)).toBeVisible({ timeout: 15_000 })
        await page.keyboard.type(first)
        await page.keyboard.press("Enter")
        // 回车后马上接着打，不等任何东西
        await page.keyboard.type("def")
        await page.waitForTimeout(2_000)
        await expect(focusedComposer(page)).toHaveText("def", {
          timeout: 5_000,
        })
        await shot(page, "R2450", "enter-then-type")
      }
    )
  } finally {
    // 输入框清空，不留草稿
    if (
      await focusedComposer(page)
        .count()
        .catch(() => 0)
    ) {
      await page.keyboard.press("ControlOrMeta+a").catch(() => {})
      await page.keyboard.press("Backspace").catch(() => {})
    }
    await deleteByTitle(page, first).catch(() => {})
  }
})
