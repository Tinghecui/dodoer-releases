// 固定用例：账户。
// Q16（#2461）：账户菜单和「设置 → 账户」看得到我是谁、在哪台。只看不改，不造数据。
// Q17（#2462）：门户会话过期后，「会话已过期」弹框里点一次「前往登录」就到门户登录页，登录完回到原来那一页。
// A7（#2463）：CoTeam 的登录页说团队账户和「我的设备」，不再说上游的「桌面端」「设置 → Web 服务」。
// 只在现搭的真 Cowork 上走：alice 经门户登录进工作区；Q17 要删 alice 的门户 cookie，验收机的长期账户不动，裸 codeg-server 没有门户。
// 每条测试一个新的浏览器上下文；用例之间互不依赖。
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
  api,
  hostOf,
} from "./lib.mjs"

// 界面上该显示的名字：服务器 `cowork_team` 的 status 里的显示名，没填用用户名
async function expectedName(page) {
  const r = await api(page, ME.url, "cowork_team", { op: "status" })
  let me = {}
  try {
    me = JSON.parse(r.body).me || {}
  } catch {}
  const label = typeof me.label === "string" ? me.label.trim() : ""
  return label || (typeof me.name === "string" && me.name) || ME.name
}

test("Q16 账户里看得到我是谁、在哪台", async ({ page }) => {
  test.skip(!COWORK, "只在现搭的真 Cowork 上走")
  await enterWorkspace(page)
  const host = hostOf(ME.url)
  const name = await expectedName(page)

  await point(
    "点开账户菜单，最上面有自己的名字和工作区的主机名",
    "账户菜单里看不到自己的名字或服务器地址",
    async () => {
      await page
        .getByRole("button", { name: /^(账户|帳戶|Account)$/ })
        .first()
        .click()
      const block = page
        .getByRole("menu")
        .getByTestId("cowork-account-identity")
      await expect(block).toBeVisible({ timeout: 15_000 })
      await expect(block).toContainText(name, { timeout: 15_000 })
      await expect(block).toContainText(host)
      await page.keyboard.press("Escape")
    }
  )

  await point(
    "「设置 → 账户」最上面有同样的名字和主机名",
    "设置的账户页看不到自己的名字或服务器地址",
    async () => {
      await page.goto(`${ME.url}/settings/account`)
      const block = page.getByTestId("cowork-account-identity")
      await expect(block).toBeVisible({ timeout: 20_000 })
      await expect(block).toContainText(name, { timeout: 15_000 })
      await expect(block).toContainText(host)
      await shot(page, "Q16", "设置账户页身份")
    }
  )
})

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

test("A7 CoTeam 的登录页不再说上游的话", async ({ page }) => {
  test.skip(!COWORK, "只在真 Cowork 上走")
  // 真 Cowork 上 nginx 先把没登录的请求送去门户（A1），工作区自带的登录页
  // 露不出来；这一页只在服务器连不上这类情况下才亮出表单。所以先从门户登录，
  // 再让这个页面的健康检查连不上，打开 /login?token=wrong：表单带着
  // 「无法连接到服务器」出来，错误的令牌也不会真的发到服务器（不记令牌错误）。
  await portalLogin(page, ME.name, ME.password, {
    expectHost: hostOf(ME.url),
  })
  await page.route("**/api/health", (route) => route.abort())
  await point(
    "打开工作区的 /login?token=wrong，令牌表单和「无法连接到服务器」出来",
    "CoTeam 的登录页没有亮出令牌表单",
    async () => {
      await page.goto(`${ME.url}/login?token=wrong`)
      await expect(page.locator('input[type="password"]')).toBeVisible({
        timeout: 30_000,
      })
      await expect(
        page.getByText(/无法连接到服务器|Unable to connect to the server/)
      ).toBeVisible()
    }
  )
  await point(
    "登录页上有「我的设备」和「通过 CoTeam 门户登录」按钮",
    "CoTeam 的登录页没说去「我的设备」建令牌，或没有门户登录按钮",
    async () => {
      await expect(page.getByText(/我的设备|My devices/)).toBeVisible()
      await expect(
        page.getByRole("link", {
          name: /通过 CoTeam 门户登录|Sign in through the CoTeam portal/,
        })
      ).toBeVisible()
    }
  )
  await point(
    "登录页上没有「Web 服务」和「桌面端」字样",
    "CoTeam 的登录页还在说「桌面端」「设置 → Web 服务」",
    async () => {
      const text = await page.evaluate(() => document.body.innerText)
      expect(text).not.toMatch(/Web 服务|Web Service|桌面端|desktop app/)
    }
  )
  await shot(page, "A7", "登录页说明")
})
