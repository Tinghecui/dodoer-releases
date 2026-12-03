// 门户管理员：Q7 停用、启用、重置密码（stories.md 的 Q 节）。只在现搭的真 Cowork 上走，验收机上整条跳过（会开号、改账户）。
// 不用 alice、bob：admin 现开一个一次性员工，停用后他登录被拒、启用后能登录、重置登录密码后他已有的登录失效，
// 停用和重置先在确认框点一次「取消」看它没动，再确认；最后在审计页找这几条记录。结束时删掉这个员工。
// 员工没改过初始密码：「能登录」= 门户收下密码、带到「修改初始密码」页（不进工作区，不依赖他的子域名）。
import {
  test,
  expect,
  E,
  COWORK,
  PORTAL,
  point,
  shot,
  portalLogin,
  envNote,
  watchPageErrors,
} from "./lib.mjs"

// 一次性员工的名字（门户的规则：小写字母开头，2–20 位字母数字）；Q6 用的是 pzdave，不撞
const NAME = "pzqseven"

// 在门户页面里发请求（带 admin 的 cookie，浏览器自己带 Origin），返回状态码和正文
const portalFetch = (page, method, path, body) =>
  page.evaluate(
    async ([m, p, b]) => {
      const r = await fetch(p, {
        method: m,
        headers: { "content-type": "application/json" },
        body: m === "GET" ? undefined : JSON.stringify(b ?? {}),
        credentials: "same-origin",
      })
      return { status: r.status, body: await r.text().catch(() => "") }
    },
    [method, path, body]
  )

// 删掉这个一次性员工（上一次没收拾掉的、这一次的）；没有就什么都不做。返回 HTTP 状态码，没有这个员工时是 0
async function removeEmployee(page) {
  const list = await portalFetch(page, "GET", "/api/users")
  let users = []
  try {
    users = JSON.parse(list.body)
  } catch {}
  if (!Array.isArray(users) || !users.some((u) => u.name === NAME)) return 0
  return (await portalFetch(page, "DELETE", `/api/users/${NAME}`, {})).status
}

// 点一个会弹确认框（window.confirm）的按钮：accept 决定点「确定」还是「取消」，返回确认框里的话。
// 没弹出确认框时这一步失败（按钮执行了也不知道是不是用户确认过的）
async function clickConfirm(page, button, accept) {
  let message = null
  const answer = async (d) => {
    message = d.message()
    await (accept ? d.accept() : d.dismiss())
  }
  page.once("dialog", answer)
  try {
    await button.click()
    await expect
      .poll(() => message, { timeout: 10_000, message: "点了没有弹出确认框" })
      .not.toBeNull()
  } finally {
    page.off("dialog", answer)
  }
  return message
}

test("Q7 管理员停用、启用、重置密码", async ({ page, browser }) => {
  test.skip(
    !COWORK,
    "只在现搭的真 Cowork 上走（要开一个一次性员工、改他的账户；验收机上不做）"
  )
  // 开号要半分钟到三分钟，后面还有停用、启用（daemon 起停）和删除
  test.setTimeout(480_000)
  watchPageErrors(page)
  // 员工那边用另一个浏览器上下文（和 admin 的 cookie 分开）；配置里的 use 不会自动带到新上下文
  const employee = await browser.newContext({
    ignoreHTTPSErrors: true,
    locale: "zh-CN",
  })
  const emp = await employee.newPage()
  watchPageErrors(emp)
  // 员工这个浏览器上下文的登录还算不算数（/api/me 没改密码也能调）
  const empSession = async () =>
    (
      await employee.request.get(`${PORTAL}/api/me`, {
        failOnStatusCode: false,
        maxRedirects: 0,
      })
    ).status()

  // 发到这个员工的停用、启用、重置接口的请求（看「取消」以后有没有偷偷发出去）
  const posts = { disable: 0, enable: 0, "reset-password": 0 }
  page.on("request", (r) => {
    if (r.method() !== "POST") return
    const m = new RegExp(
      `/api/users/${NAME}/(disable|enable|reset-password)$`
    ).exec(new URL(r.url()).pathname)
    if (m) posts[m[1]]++
  })

  const userRow = () => page.getByRole("row").filter({ hasText: NAME }).first()
  // 那一行的「更多」下拉里的按钮
  const rowAction = async (label) => {
    await userRow().locator("summary").filter({ hasText: "更多" }).click()
    const btn = userRow().getByRole("button", { name: label, exact: true })
    await expect(btn).toBeVisible({ timeout: 10_000 })
    return btn
  }
  const notice = page.locator(".notice")
  const closeNotice = async () => {
    if (await page.locator(".notice .close").count())
      await page.locator(".notice .close").first().click()
  }

  let password = ""
  let created = false
  try {
    await point(
      `admin 登录门户进员工页，开通一次性员工 ${NAME}，看到他的初始密码`,
      "管理员开通一次性员工失败",
      async () => {
        await portalLogin(page, "admin", E.AIQA_ADMIN_PASSWORD)
        await expect(page).toHaveURL(/\/admin/, { timeout: 20_000 })
        // 上一次没收拾掉的（重跑）先删掉
        await removeEmployee(page)
        await page.goto(`${PORTAL}/admin/users`)
        const name = page.getByLabel(/名字（小写/)
        await expect(name).toBeVisible({ timeout: 20_000 })
        await name.fill(NAME)
        await page.getByLabel("显示名").fill("P0 Q7 一次性")
        created = true
        await page.getByRole("button", { name: "开通", exact: true }).click()
        await expect(page.getByText(/只显示这一次/)).toBeVisible({
          timeout: 180_000,
        })
        // passwordNotice：「用户名：<名字>　初始密码：<密码>」，两个都在 .secret 里
        password = (
          await page.locator(".notice.success .secret").nth(1).innerText()
        ).trim()
        expect(password, "开通的提示里没有初始密码").not.toBe("")
        await expect(userRow()).toBeVisible({ timeout: 20_000 })
        await closeNotice()
      }
    )

    await point(
      `${NAME} 那一行「更多」→「停用」先弹确认框、说清要停用谁；点「取消」后没有停用`,
      "管理员停用员工没有确认",
      async () => {
        const before = posts.disable
        const msg = await clickConfirm(page, await rowAction("停用"), false)
        expect(msg).toContain(NAME)
        expect(msg).toContain("停用")
        await page.waitForTimeout(1000)
        expect(posts.disable, "确认框点了「取消」，还是发了停用请求").toBe(
          before
        )
        await expect(userRow()).not.toContainText("已停用")
      }
    )

    await point(
      `确认停用后 ${NAME} 那一行显示「已停用」`,
      "管理员停用员工后列表没显示已停用",
      async () => {
        await clickConfirm(page, await rowAction("停用"), true)
        await expect(userRow()).toContainText("已停用", { timeout: 60_000 })
        await expect(page.locator(".notice.error")).toHaveCount(0)
      }
    )

    await point(
      `停用后 ${NAME} 用正确的密码登录被拒，说明「账户已停用，请联系管理员」`,
      "员工被停用后还能登录",
      async () => {
        await portalLogin(emp, NAME, password)
        await expect(emp.getByText("这个账户已停用，请联系管理员")).toBeVisible(
          {
            timeout: 15_000,
          }
        )
        await expect(emp).not.toHaveURL(/\/password/)
        expect(await empSession(), "被拒了却拿到了登录").toBe(401)
      }
    )
    await shot(emp, "Q7", "disabled-refused")

    await point(
      `${NAME} 那一行「更多」→「启用」后不再显示「已停用」`,
      "管理员启用员工后列表还是已停用",
      async () => {
        // 启用不是危险操作，产品不要确认；以后加了确认框就点确定
        const ok = (d) => d.accept().catch(() => {})
        page.on("dialog", ok)
        try {
          await (await rowAction("启用")).click()
          await expect(userRow()).not.toContainText("已停用", {
            timeout: 90_000,
          })
        } finally {
          page.off("dialog", ok)
        }
        await expect(page.locator(".notice.error")).toHaveCount(0)
        expect(posts.enable).toBeGreaterThan(0)
      }
    )

    await point(
      `启用后 ${NAME} 用原来的密码能登录（被带到「修改初始密码」），登录算数`,
      "员工重新启用后登录不了",
      async () => {
        await portalLogin(emp, NAME, password)
        await expect(emp).toHaveURL(/\/password/, { timeout: 15_000 })
        await expect(emp.getByText("修改初始密码")).toBeVisible()
        expect(await empSession(), "登录后员工的接口不认他").toBe(200)
      }
    )

    await point(
      `${NAME} 那一行「更多」→「重置登录密码」先弹确认框、说清他现有的登录会失效；点「取消」后密码没换、他的登录还在`,
      "管理员重置员工密码没有确认",
      async () => {
        const before = posts["reset-password"]
        const msg = await clickConfirm(
          page,
          await rowAction("重置登录密码"),
          false
        )
        expect(msg).toContain(NAME)
        expect(msg).toMatch(/登录会失效/)
        await page.waitForTimeout(1000)
        expect(
          posts["reset-password"],
          "确认框点了「取消」，还是发了重置请求"
        ).toBe(before)
        expect(await empSession(), "取消了重置，员工的登录却没了").toBe(200)
      }
    )

    let fresh = ""
    await point(
      `确认重置后看到「已重置 ${NAME} 的登录密码」和新的初始密码`,
      "管理员重置员工密码后没给出新密码",
      async () => {
        await clickConfirm(page, await rowAction("重置登录密码"), true)
        await expect(notice.filter({ hasText: "已重置" })).toContainText(NAME, {
          timeout: 30_000,
        })
        fresh = (
          await page.locator(".notice.success .secret").nth(1).innerText()
        ).trim()
        expect(fresh, "重置的提示里没有新密码").not.toBe("")
        expect(fresh, "重置后的密码和原来一样").not.toBe(password)
      }
    )
    await shot(page, "Q7", "reset-password")

    await point(
      `重置后 ${NAME} 原来的登录失效：接口不认，刷新页面被送回门户登录页`,
      "重置密码后员工原来的登录还能用",
      async () => {
        await expect.poll(empSession, { timeout: 15_000 }).toBe(401)
        await emp.reload()
        await expect(emp.getByLabel("用户名")).toBeVisible({ timeout: 20_000 })
        await expect(emp).toHaveURL(/\/login/)
      }
    )

    await point(
      `重置后 ${NAME} 用原来的密码登录不了，用新密码能登录`,
      "重置密码后旧密码还能登录或新密码登录不了",
      async () => {
        await portalLogin(emp, NAME, password)
        await expect(emp).not.toHaveURL(/\/password/, { timeout: 5_000 })
        await expect(emp.getByLabel("密码", { exact: true })).toBeVisible()
        expect(await empSession(), "旧密码拿到了登录").toBe(401)
        await portalLogin(emp, NAME, fresh)
        await expect(emp).toHaveURL(/\/password/, { timeout: 15_000 })
      }
    )

    await point(
      `审计页能看到 ${NAME} 的停用、启用、重置登录密码这几条`,
      "管理员停用、启用、重置密码后审计页没有记录",
      async () => {
        await closeNotice()
        await page.getByRole("link", { name: "审计", exact: true }).click()
        await expect(page.getByText("审计日志").first()).toBeVisible({
          timeout: 20_000,
        })
        const rows = page.getByRole("row").filter({ hasText: NAME })
        for (const what of [
          /停用(员工|登录账户)/,
          /启用(员工|登录账户)/,
          /重置登录密码/,
        ])
          await expect(
            rows.filter({ hasText: what }).first(),
            `审计页没有 ${NAME} 的「${what.source}」`
          ).toBeVisible({ timeout: 20_000 })
      }
    )
    await shot(page, "Q7", "audit")
  } finally {
    await employee.close().catch(() => {})
    // 收拾：删掉这个一次性员工（界面上要过两道输入框，直接调同一个接口）；没登录进管理端时删不了，留话
    const del = await removeEmployee(page).catch(() => -1)
    if (del === -1 ? created : del !== 0 && del !== 200)
      envNote(
        `门户里可能多了一个一次性员工 ${NAME}（Q7 开的，删除时 ${del === -1 ? "出错" : `HTTP ${del}`}）`
      )
  }
})
