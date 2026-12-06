// 回归（#2591）：组员没接受进组邀请时，组长的「团队」和团队管理页标「待接受」，被邀请的人在工作区收件箱里能直接接受。
// 不动种子里的「研发组」：admin 在门户现建一个一次性的组，alice 当组长，把 eve 加进去（加进去要 eve 本人接受）。
// 依次看：frank（兼管理员）的 设置→团队管理→组 里 eve 标「待接受」、按钮是「撤回邀请」；alice 的侧栏「团队」切到这个组，
// 不写「组里还没有成员」而写「1 人待接受邀请」；eve 的收件箱里有这个组的邀请，点「接受」后 alice 的「团队」里出现 eve。
// 结束时 admin 删掉这个组（不删人、不删会话）。只在现搭的真 Cowork 上走（要建组、要 frank 和 eve 的密码）。
import {
  test,
  expect,
  E,
  COWORK,
  PORTAL,
  point,
  shot,
  portalLogin,
  enterWorkspace,
  hostOf,
  watchPageErrors,
} from "../lib.mjs"

const DOMAIN = E.AIQA_DOMAIN || ""
const sub = (u) => `https://${u}.${DOMAIN}`
// 一条没过时 Playwright 换新进程重跑：组名带上种子和时间，免得和重跑前那次撞名（组名最长 40 字，不能有冒号、逗号）
const SEED = process.env.P0_SEED || "local"
const GROUP = `R2591组-${SEED.slice(-8)}-${Date.now().toString(36)}`
  .replace(/[^\w一-鿿-]/g, "")
  .slice(0, 40)

// 在门户页面里发请求（带 admin 的 cookie），返回状态码和解析好的正文
const portalFetch = (page, method, path, body) =>
  page.evaluate(
    async ([m, p, b]) => {
      const r = await fetch(p, {
        method: m,
        headers: { "content-type": "application/json" },
        body: m === "GET" ? undefined : JSON.stringify(b ?? {}),
        credentials: "same-origin",
      })
      const text = await r.text().catch(() => "")
      let json = null
      try {
        json = JSON.parse(text)
      } catch {}
      return { status: r.status, json, text }
    },
    [method, path, body]
  )

// 新开一个浏览器上下文（各人的 cookie 分开）；配置里的 use 不会自动带到新上下文
const newPage = async (browser) =>
  (
    await browser.newContext({ ignoreHTTPSErrors: true, locale: "zh-CN" })
  ).newPage()

// 以员工身份登录门户、进他自己的工作区
async function enterAs(page, name, password) {
  await portalLogin(page, name, password, { expectHost: hostOf(sub(name)) })
  if (!/\/workspace/.test(page.url())) await page.goto(`${sub(name)}/workspace`)
}

// alice 侧栏切到「团队」，组选到这一次的组（她还是「研发组」的组长，会有组的下拉框）
async function openTeam(page) {
  await page.locator('[data-team-scope="team"]').first().click()
  const list = page.locator("[data-team-members-list]").first()
  await expect(list).toBeVisible({ timeout: 30_000 })
  const select = list.locator("[data-team-group-select]")
  if (await select.count()) await select.selectOption({ label: GROUP })
  return list
}

test("R2591 组员没接受邀请时组长团队档写组里还没有成员", async ({
  page,
  browser,
}) => {
  test.skip(
    !COWORK || !E.AIQA_FRANK_PASSWORD || !E.AIQA_EVE_PASSWORD,
    "只在现搭的真 Cowork 上走（要现建一个组，要兼管理员 frank 和员工 eve 的密码）"
  )
  test.setTimeout(300_000)
  watchPageErrors(page)
  const admin = await newPage(browser)
  const frank = await newPage(browser)
  const eve = await newPage(browser)
  let groupId = null
  try {
    await point(
      `admin 在门户建组「${GROUP}」，alice 当组长，把 eve 加进组（eve 还没接受）`,
      "门户建组、加人没成功",
      async () => {
        await portalLogin(admin, "admin", E.AIQA_ADMIN_PASSWORD)
        await admin.waitForURL(/\/admin/, { timeout: 30_000 })
        const created = await portalFetch(admin, "POST", "/api/groups", {
          name: GROUP,
        })
        expect(created.status, created.text).toBeLessThan(300)
        groupId = created.json.id
        for (const [path, name] of [
          ["members", "alice"],
          ["leaders", "alice"],
          ["members", "eve"],
        ]) {
          const r = await portalFetch(
            admin,
            "POST",
            `/api/groups/${groupId}/${path}`,
            { name }
          )
          expect(r.status, r.text).toBeLessThan(300)
        }
      }
    )

    await point(
      "frank 在 设置→团队管理→组 里看到 eve 那一行标「待接受」，按钮写「撤回邀请」",
      "团队管理页没把还没接受邀请的人标成「待接受」",
      async () => {
        await enterAs(frank, "frank", E.AIQA_FRANK_PASSWORD)
        await frank.goto(`${sub("frank")}/settings/team-admin`)
        await frank.getByRole("tab", { name: "组", exact: true }).click()
        const card = frank
          .getByRole("heading", { name: GROUP, exact: true })
          .locator("xpath=ancestor::*[.//li][1]")
        const row = card.locator("li").filter({ hasText: "伊芙" })
        await expect(row).toBeVisible({ timeout: 30_000 })
        await expect(row.getByText("待接受", { exact: true })).toBeVisible()
        await expect(
          row.getByRole("button", { name: "撤回邀请", exact: true })
        ).toBeVisible()
      }
    )

    await point(
      "alice 的侧栏「团队」切到这个组：不写「组里还没有成员」，写「1 人待接受邀请」，列出伊芙并标「待接受」",
      "组员没接受邀请时组长团队档写组里还没有成员",
      async () => {
        await enterWorkspace(page)
        const list = await openTeam(page)
        await expect(list.getByText("1 人待接受邀请")).toBeVisible({
          timeout: 30_000,
        })
        await expect(list.getByText("组里还没有成员")).toHaveCount(0)
        const pending = list.locator('[data-team-pending-member="eve"]')
        await expect(pending).toContainText("伊芙")
        await expect(pending).toContainText("待接受")
      }
    )

    await point(
      `eve 的工作区收件箱里有「${GROUP}」的邀请，写明组长能看到全部会话，带「接受」「拒绝」，点「接受」后这条消失`,
      "被邀请进组的人在工作区收件箱里看不到邀请、不能直接接受",
      async () => {
        await enterAs(eve, "eve", E.AIQA_EVE_PASSWORD)
        await eve.locator("[data-team-inbox-button]").first().click({
          timeout: 60_000,
        })
        const item = eve
          .locator("[data-team-inbox] [data-inbox-item]")
          .filter({ hasText: GROUP })
        await expect(item).toBeVisible({ timeout: 30_000 })
        await expect(item).toContainText("全部会话")
        await expect(
          item.getByRole("button", { name: "拒绝", exact: true })
        ).toBeVisible()
        await item.getByRole("button", { name: "接受", exact: true }).click()
        await expect(item).toHaveCount(0, { timeout: 15_000 })
      }
    )

    await point(
      "eve 接受后，alice 刷新再看「团队」：伊芙成了组员，没有「待接受」了",
      "组员接受邀请后组长的团队档里还是没有他",
      async () => {
        await page.reload()
        const list = await openTeam(page)
        await expect(list.locator('[data-team-member="eve"]')).toBeVisible({
          timeout: 30_000,
        })
        await expect(list.locator("[data-team-pending-member]")).toHaveCount(0)
      }
    )
    await shot(page, "R2591", "leader-sees-accepted-member")
  } finally {
    // 删掉这一次的组（不删人、不删会话）；删不掉不算用例没过
    if (groupId !== null && PORTAL)
      await portalFetch(admin, "DELETE", `/api/groups/${groupId}`).catch(
        () => {}
      )
    for (const p of [admin, frank, eve])
      await p
        .context()
        .close()
        .catch(() => {})
  }
})
