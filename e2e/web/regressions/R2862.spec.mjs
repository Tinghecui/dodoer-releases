// 回归（#2862）：新员工第一次进工作区，空工作区的「从这里开始」不提要先去门户配 AI 账户。
// 用 bob（p0-1-portal 的 Q2 走过他的首次登录、改了密码，新密码留在 bobPassword 里；按文件名顺序 Q2 先跑）：
// 他的工作区还没有项目，「从这里开始」第一步要是「先在门户配好 AI 账户」，旁边的「去门户配置 AI 账户」在新标签页打开门户的 AI 账户。
// Cowork 默认「标签页跟随文件夹」，空工作区先是「没有打开的聊天 / 新建聊天」，入门卡片在点「新建聊天」后的欢迎页里（复现步骤 2）。
// 只看、不建项目、不发消息，不留数据（新建聊天只开一个空标签）。首句失败的提示要真智能体没配账户才出得来，由 vitest（i18n.test.ts、turn-error-part-sign-in.test.tsx）盖。
import {
  test,
  expect,
  E,
  COWORK,
  point,
  shot,
  portalLogin,
  hostOf,
  readNote,
  watchPageErrors,
} from "../lib.mjs"

const DOMAIN = E.AIQA_DOMAIN || ""
const BOB = `https://bob.${DOMAIN}`

test("R2862 新员工空工作区不提要先在门户配 AI 账户", async ({ page }) => {
  const password = readNote("bobPassword")
  test.skip(
    !COWORK || !password,
    "只在现搭的真 Cowork 上走（要 Q2 改好的 bob 的密码）"
  )
  watchPageErrors(page)
  await point(
    "bob 经门户登录，进到他自己还没有项目的工作区",
    "新员工没能进到自己的工作区",
    async () => {
      await portalLogin(page, "bob", password, { expectHost: hostOf(BOB) })
      if (!/\/workspace/.test(page.url())) await page.goto(`${BOB}/workspace`)
      await expect(page.locator("aside").first()).toBeVisible({
        timeout: 30_000,
      })
    }
  )
  const card = page.getByTestId("cowork-getting-started")
  await point(
    "空工作区点「新建聊天」，打开带「从这里开始」的欢迎页",
    "新员工的空工作区点「新建聊天」后没有出现入门卡片",
    async () => {
      const newChat = page
        .getByRole("button", { name: "新建聊天", exact: true })
        .first()
      // 标签页跟随文件夹关掉时欢迎页已经在了，不用再点
      await expect(card.or(newChat).first()).toBeVisible({ timeout: 30_000 })
      if (!(await card.isVisible())) await newChat.click()
      await expect(card).toBeVisible({ timeout: 30_000 })
    }
  )
  await point(
    "「从这里开始」的第一步是「先在门户配好 AI 账户」，后面才是新建或打开项目",
    "新同事空工作区不提要先配 AI 账户",
    async () => {
      const steps = card.locator("ol > li")
      await expect(steps.first()).toContainText("先在门户配好 AI 账户")
      await expect(steps.nth(1)).toContainText("新建或打开一个项目")
    }
  )
  await point(
    "点第一步的「去门户配置 AI 账户」，新标签页打开门户的 AI 账户（/me#ai-accounts）",
    "入门卡片里没有能打开门户 AI 账户的入口",
    async () => {
      const [tab] = await Promise.all([
        page.context().waitForEvent("page", { timeout: 15_000 }),
        card
          .locator("ol > li")
          .first()
          .getByRole("button", { name: "去门户配置 AI 账户" })
          .click(),
      ])
      // 工作区的 /_cowork/account 会被转到门户的 /me，锚点 #ai-accounts 跟着走
      await expect(tab).toHaveURL(/\/(me|_cowork\/account)#ai-accounts$/, {
        timeout: 15_000,
      })
      await tab.close().catch(() => {})
    }
  )
  await shot(page, "R2862", "getting-started-ai-account")
})
