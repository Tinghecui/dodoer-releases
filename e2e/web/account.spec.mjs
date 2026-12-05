// 固定用例：账户（登录失效以后怎么回来）。
// Q17（#2462）：门户会话过期后，「会话已过期」弹框里点一次「前往登录」就到门户登录页，登录完回到原来那一页。
// 只在现搭的真 Cowork 上走：要删 alice 的门户 cookie，验收机的长期账户不动，裸 codeg-server 没有门户。
import {
  test,
  expect,
  COWORK,
  ME,
  PORTAL,
  point,
  shot,
  enterWorkspace,
  portalLogin,
  hostOf,
} from "./lib.mjs"

test("Q17 登录过期后一次点击回到原来那一页", async ({ page }) => {
  test.skip(!COWORK, "只在真 Cowork 上走（要删门户的会话 cookie）")
  await enterWorkspace(page)
  // 带一个参数，顺带看回来时参数也原样带回来了
  const back = `${ME.url}/settings/account?from=q17`
  await page.goto(back)
  await expect(page.getByText("我的账户").first()).toBeVisible({
    timeout: 30_000,
  })

  await point(
    "删掉门户的会话 cookie 后再发一次请求，出现「会话已过期」",
    "门户登录过期后网页没有提示会话已过期",
    async () => {
      // 这个浏览器上下文只有 alice 自己，cookie 全删等于删门户的会话 cookie
      await page.context().clearCookies()
      // 浏览器报一次断网：网页立刻拿当前登录去问一次服务器，这次请求会被拒
      await page.evaluate(() => window.dispatchEvent(new Event("offline")))
      await page.evaluate(() => window.dispatchEvent(new Event("online")))
      await expect(
        page.getByRole("alertdialog").getByText("会话已过期")
      ).toBeVisible({ timeout: 30_000 })
    }
  )

  await point(
    "点一次「前往登录」就到门户的登录页",
    "会话过期后点「前往登录」没有直接到门户登录页",
    async () => {
      await page
        .getByRole("alertdialog")
        .getByRole("button", { name: "前往登录" })
        .click()
      await expect
        .poll(() => hostOf(page.url()), { timeout: 30_000 })
        .toBe(hostOf(PORTAL))
      await expect(page.getByLabel("用户名")).toBeVisible({ timeout: 30_000 })
    }
  )

  await point(
    "在门户登录后回到「设置 → 账户」这一页（不是工作区首页）",
    "会话过期重新登录后没有回到原来那一页",
    async () => {
      await portalLogin(page, ME.name, ME.password, {
        here: true,
        expectHost: hostOf(ME.url),
      })
      await expect
        .poll(
          () => {
            const u = new URL(page.url())
            return `${u.pathname}${u.search}`
          },
          { timeout: 30_000 }
        )
        .toBe("/settings/account?from=q17")
      await expect(page.getByText("我的账户").first()).toBeVisible({
        timeout: 30_000,
      })
      await expect(page.getByRole("alertdialog")).toHaveCount(0)
    }
  )
  await shot(page, "Q17", "back-to-account")
})
