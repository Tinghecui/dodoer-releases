// 回归（#2862）：新员工第一次进工作区，空工作区的「从这里开始」不提要先去门户配 AI 账户。
// #2896：原来用 bob，可每轮搭环境时已经给 bob 预置了项目 bob-notes（seed-cowork.sh「补测试员常缺的」），工作区不是空的，
// 入门卡片按设计只在一个项目都没有时出现，所以这条一直没过。改成照 portal-admin.spec.mjs（Q7）的做法：admin 在门户现开一个一次性员工，
// 走完他的首次登录（改初始密码、看「使用前请知悉」），进他自己真正空着的工作区，结束时删掉这个员工。
// 一次性员工的子域名不在 seed 写的 /etc/hosts 里（那里只有固定的几个名字），这个文件的浏览器用 Chromium 的 --host-resolver-rules 把它指到本机，
// 证书由假 certbot 在开号时签，ignoreHTTPSErrors 照旧。
// Cowork 默认「标签页跟随文件夹」，空工作区先是「没有打开的聊天 / 新建聊天」，入门卡片在点「新建聊天」后的欢迎页里（复现步骤 2）。
// 只看、不建项目、不发消息。首句失败的提示要真智能体没配账户才出得来，由 vitest（i18n.test.ts、turn-error-part-sign-in.test.tsx）盖。
import {
  test,
  expect,
  E,
  COWORK,
  PORTAL,
  point,
  shot,
  portalLogin,
  hostOf,
  envNote,
  strongPassword,
  watchPageErrors,
} from "../lib.mjs"

const DOMAIN = E.AIQA_DOMAIN || ""
// 一次性员工的名字（门户的规则：小写字母开头，2–20 位字母数字）；Q6 的 pzdave、Q7 的 pzqseven 不撞
const NAME = "pzrnew"
const HOST = `${NAME}.${DOMAIN}`

// 这个文件的浏览器把一次性员工的子域名解析到本机（和 seed 给固定员工写的 /etc/hosts 一样指 127.0.0.1）
test.use({
  launchOptions: DOMAIN
    ? { args: [`--host-resolver-rules=MAP ${HOST} 127.0.0.1`] }
    : {},
})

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

test("R2862 新员工空工作区不提要先在门户配 AI 账户", async ({
  page,
  browser,
}) => {
  test.skip(
    !COWORK || !DOMAIN,
    "只在现搭的真 Cowork 上走（要开一个一次性员工、走他的首次登录；验收机上不做）"
  )
  // 开号要半分钟到三分钟，后面还有首次登录、等他的 codeg 起来和删除
  test.setTimeout(480_000)
  watchPageErrors(page)
  // 员工那边用另一个浏览器上下文（和 admin 的 cookie 分开）；配置里的 use 不会自动带到新上下文
  const employee = await browser.newContext({
    ignoreHTTPSErrors: true,
    locale: "zh-CN",
    viewport: { width: 1280, height: 800 },
  })
  const emp = await employee.newPage()
  watchPageErrors(emp)

  let created = false
  try {
    let initial = ""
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
        await page.getByLabel("显示名").fill("R2862 一次性")
        created = true
        await page.getByRole("button", { name: "开通", exact: true }).click()
        await expect(page.getByText(/只显示这一次/)).toBeVisible({
          timeout: 180_000,
        })
        // passwordNotice：「用户名：<名字>　初始密码：<密码>」，两个都在 .secret 里
        initial = (
          await page.locator(".notice.success .secret").nth(1).innerText()
        ).trim()
        expect(initial, "开通的提示里没有初始密码").not.toBe("")
      }
    )

    await point(
      `${NAME} 第一次登录改好初始密码，进到他自己还没有项目的工作区`,
      "新员工没能进到自己的工作区",
      async () => {
        await portalLogin(emp, NAME, initial)
        await expect(emp).toHaveURL(/\/password/, { timeout: 15_000 })
        const pw = strongPassword()
        await emp.getByLabel("初始密码").fill(initial)
        await emp.getByLabel("新密码", { exact: true }).fill(pw)
        await emp.getByLabel("再输一次新密码").fill(pw)
        await emp.getByRole("button", { name: "修改密码" }).click()
        const ack = emp.getByRole("button", { name: /^我知道了/ })
        await expect(async () => {
          if (await ack.isVisible().catch(() => false)) await ack.click()
          expect(hostOf(emp.url())).toBe(HOST)
        }).toPass({ timeout: 90_000, intervals: [500, 1000, 2000] })
        if (!/\/workspace/.test(emp.url()))
          await emp.goto(`https://${HOST}/workspace`)
        await expect(emp.locator("aside").first()).toBeVisible({
          timeout: 60_000,
        })
      }
    )

    const card = emp.getByTestId("cowork-getting-started")
    await point(
      "空工作区点「新建聊天」，打开带「从这里开始」的欢迎页",
      "新员工的空工作区点「新建聊天」后没有出现入门卡片",
      async () => {
        const newChat = emp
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
          employee.waitForEvent("page", { timeout: 15_000 }),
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
    await shot(emp, "R2862", "getting-started-ai-account")
  } finally {
    await employee.close().catch(() => {})
    // 收拾：删掉这个一次性员工（界面上要过两道输入框，直接调同一个接口）；没登录进管理端时删不了，留话
    const del = await removeEmployee(page).catch(() => -1)
    if (del === -1 ? created : del !== 0 && del !== 200)
      envNote(
        `门户里可能多了一个一次性员工 ${NAME}（R2862 开的，删除时 ${del === -1 ? "出错" : `HTTP ${del}`}）`
      )
  }
})
