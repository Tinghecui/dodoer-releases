// R1302：新建会话后马上打字，开头的字丢了（#1302）。
// 按 issue 的复测步骤：按 Ctrl+T、点侧栏项目上的「新建会话」后立刻打字，等一会儿看新输入框里是不是打的全部字。
// 不发消息（不落库）；结束时把输入框清空，空草稿标签自己会收掉。不改 alice 的设置。
// 打完回车自动发出去那一步要智能体回话，这里没有假智能体，由 vitest（message-input.test.tsx）盖。
import {
  test,
  expect,
  COWORK,
  VERIFY,
  BARE,
  point,
  shot,
  enterWorkspace,
  watchPageErrors,
} from "../lib.mjs"

const TYPED = "ABCDEFGHIJ一二三四五"

// 当前拿着焦点的输入框（新会话的输入框准备好后焦点在它上面）
const focusedComposer = (page) => page.locator('[role="textbox"]:focus')

// 把输入框清空，不留草稿
async function clearComposer(page) {
  const box = focusedComposer(page)
  if (await box.count().catch(() => 0)) {
    await page.keyboard.press("ControlOrMeta+a")
    await page.keyboard.press("Backspace")
  }
}

test("R1302 新建会话后马上打字，打的字一个不丢", async ({ page }) => {
  test.skip(!COWORK && !VERIFY && !BARE, "要有工作区")
  watchPageErrors(page)
  await enterWorkspace(page)

  await point(
    "按 Ctrl+T 后马上打字，1 秒后新输入框里是打的全部字",
    "按 Ctrl+T 后马上打字，开头的字丢了",
    async () => {
      // 先点一下页面空白处，焦点不在任何输入框里
      await page
        .locator("main")
        .first()
        .click({ position: { x: 5, y: 5 } })
      await page.keyboard.press("Control+t")
      // 同一瞬间就打，不等输入框
      await page.keyboard.type(TYPED)
      await page.waitForTimeout(1_000)
      await expect(focusedComposer(page)).toHaveText(TYPED, {
        timeout: 5_000,
      })
      await shot(page, "R1302", "ctrl-t")
      await clearComposer(page)
    }
  )

  await point(
    "点侧栏项目上的「新建会话」后马上打字，新输入框里是打的全部字",
    "点「新建会话」后马上打字，开头的字丢了",
    async () => {
      const project = page
        .locator("aside")
        .first()
        .getByText("demo", { exact: true })
        .first()
      await project.hover()
      const newSession = page
        .locator("aside")
        .first()
        .getByRole("button", { name: "新建会话" })
        .first()
      await newSession.click()
      await page.keyboard.type(TYPED)
      await page.waitForTimeout(1_000)
      await expect(focusedComposer(page)).toHaveText(TYPED, {
        timeout: 5_000,
      })
      await shot(page, "R1302", "folder-new-session")
      await clearComposer(page)
    }
  )
})
