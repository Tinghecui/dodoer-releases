// 留言、交给智能体（#2986，故事 Y6、Y7）。
// Y6：留言栏标已读只算到页面上显示出来的那一条：alice 的留言栏拉到 eve 的第 1 条、标已读的请求还在路上时 eve 又留了一条，
//     标已读到了服务器也不能把第 2 条一起清掉，收件箱里仍有 1 条新留言。用页面拦截把 alice 的标已读压住，等 eve 写完再放行，结果不靠手快。
// Y7：把留言交给智能体以后服务器登记（comment_forwarded）失败一次：留言旁边写「已放进排队区，登记没成功 · 重试」，点重试后提示消失，
//     刷新后按钮是「已交给智能体」、点不了。用页面拦截让一次登记失败，不改服务器。
// 两条都自己造数据：alice 在 demo 里现建一个空会话（采集服务几秒内同步给控制面）、分享给 eve，eve 用接口留言；
// 结束时删掉留言、取消分享、删掉会话。只在现搭的真 Cowork 上走（要 eve 的密码、要两个员工）。
import {
  test,
  expect,
  E,
  COWORK,
  ME,
  point,
  shot,
  portalLogin,
  enterWorkspace,
  api,
  hostOf,
  watchPageErrors,
} from "./lib.mjs"

const DOMAIN = E.AIQA_DOMAIN || ""
const sub = (u) => `https://${u}.${DOMAIN}`
// 一条没过时 Playwright 换新进程重跑：名字带上种子和时间，免得和重跑前那次撞上
const SEED = process.env.P0_SEED || "local"
const uniq = () => `${SEED.slice(-6)}-${Date.now().toString(36)}`
const TEAM = "**/api/cowork_team"

const parse = (text) => {
  try {
    return JSON.parse(text)
  } catch {
    return null
  }
}

// 调一次 cowork_team（走这个人自己的工作区，经 nginx 转给控制面），返回状态码和解析好的正文。
// 控制面要求请求来源（nginx 按 Origin 头转成 X-Cowork-Origin）等于这个人自己的工作区，page.request 不会自己带 Origin，
// 所以这里显式带上；不走 lib.mjs 的 api()，它不带 Origin，会被控制面拒成 403 bad_origin。
async function team(page, base, op, args = {}) {
  const origin = new URL(base).origin
  for (let i = 0; ; i++) {
    const r = await page.request.post(`${origin}/api/cowork_team`, {
      data: { ...args, op },
      headers: { origin },
      maxRedirects: 0,
      failOnStatusCode: false,
    })
    if (r.status() !== 429 || i >= 6) {
      const body = await r.text().catch(() => "")
      return { status: r.status(), body, json: parse(body) }
    }
    await page.waitForTimeout(1000 * (i + 1))
  }
}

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

// alice 在 demo 里建一个空会话，等控制面认得它以后分享给 eve；返回会话号（数字）
async function createSharedSession(page, title) {
  let folders = []
  try {
    folders = JSON.parse(
      (await api(page, ME.url, "list_open_folder_details")).body
    )
  } catch {}
  const demo = (Array.isArray(folders) ? folders : []).find(
    (f) => f.name === "demo"
  )
  expect(demo, "打开的项目里没有 demo").toBeTruthy()
  const r = await api(page, ME.url, "create_conversation", {
    folderId: demo.id,
    agentType: "claude_code",
    title,
  })
  expect(
    r.status,
    `create_conversation 的状态码：${r.body.slice(0, 200)}`
  ).toBe(200)
  const id = Number(r.body)
  expect(Number.isSafeInteger(id) && id > 0, `会话号：${r.body}`).toBe(true)
  // 采集服务每 3 秒同步一次会话记录：控制面认得这个会话之前分享会回「没有这个会话」
  await expect(async () => {
    const s = await team(page, ME.url, "share", {
      id: String(id),
      targets: [{ type: "user", name: "eve" }],
    })
    expect(s.status, `share：${s.body.slice(0, 200)}`).toBeLessThan(300)
    expect(JSON.stringify(s.json?.shares ?? [])).toContain("eve")
  }).toPass({ timeout: 60_000, intervals: [1000, 2000, 3000] })
  return id
}

// eve 在 alice 的这个会话上留一条言，返回留言号（文字）
async function eveComments(eve, id, body) {
  const r = await team(eve, sub("eve"), "comment_add", {
    owner: "alice",
    id: String(id),
    body,
  })
  expect(r.status, `comment_add：${r.body.slice(0, 200)}`).toBeLessThan(300)
  const cid = String(r.json?.id ?? "")
  expect(cid, `留言号：${r.body.slice(0, 200)}`).toMatch(/^[1-9][0-9]*$/)
  return cid
}

// alice 在侧栏点开这个会话。按会话号找卡片、不按标题：交给智能体以后，
// 没锁标题的会话会被自动改标题（真智能体那轮会这样），按原标题就找不到了
async function openSession(page, id) {
  const card = page
    .locator("aside")
    .first()
    .locator(`[data-conversation-id="${id}"]`)
    .first()
  await expect(card).toBeVisible({ timeout: 30_000 })
  await card.click()
}

// 点顶栏的「留言」打开右侧留言栏，返回留言栏
async function openComments(page) {
  const button = page.locator("[data-session-comments-button]:visible").first()
  await expect(button).toBeVisible({ timeout: 30_000 })
  if ((await button.getAttribute("aria-pressed")) !== "true")
    await button.click()
  const aside = page.locator("[data-comments-sidebar]:visible").first()
  await expect(aside).toBeVisible({ timeout: 15_000 })
  return aside
}

// 这一次造的东西收拾掉：留言、分享、会话；收拾不掉不算用例没过
async function cleanup(page, id, commentIds) {
  if (!id) return
  for (const cid of commentIds)
    await team(page, ME.url, "comment_delete", {
      owner: "alice",
      id: String(id),
      commentId: Number(cid),
    }).catch(() => {})
  await team(page, ME.url, "unshare", { id: String(id) }).catch(() => {})
  await api(page, ME.url, "delete_conversation", { conversationId: id }).catch(
    () => {}
  )
}

test("Y6 收件箱标已读不清掉刚来的留言", async ({ page, browser }) => {
  test.skip(
    !COWORK || !E.AIQA_EVE_PASSWORD,
    "只在现搭的真 Cowork 上走（要在 demo 里建会话分享给 eve，要 eve 的密码）"
  )
  test.setTimeout(240_000)
  watchPageErrors(page)
  const tag = uniq()
  const title = `Y6 留言已读 ${tag}`
  const eve = await newPage(browser)
  const commentIds = []
  let id = 0
  // 压住 alice 第一次标已读的请求：放行之前留言栏的重拉也一起压住（看不到第 2 条），
  // 这样 eve 的第 2 条一定是「alice 拉到列表以后、标已读到服务器以前」来的
  let release = () => {}
  const released = new Promise((r) => (release = r))
  let firstSeen = null
  try {
    await enterWorkspace(page)
    await enterAs(eve, "eve", E.AIQA_EVE_PASSWORD)

    await point(
      "alice 在 demo 里建一个会话分享给 eve，eve 在上面留了第 1 条言",
      "分享给同事的会话上留不了言",
      async () => {
        id = await createSharedSession(page, title)
        commentIds.push(await eveComments(eve, id, `Y6 第一条 ${tag}`))
      }
    )

    await point(
      "alice 打开这个会话的留言栏，看到第 1 条；标已读的请求带着显示到的那一条（upTo = 第 1 条的号）",
      "留言栏标已读没带上显示到的那一条",
      async () => {
        await page.route(TEAM, async (route) => {
          const b = parse(route.request().postData() || "")
          const mineReq =
            b?.id === String(id) &&
            (b?.op === "comments" || b?.op === "comments_seen")
          if (!mineReq) return route.fallback()
          if (b.op === "comments_seen" && firstSeen === null) firstSeen = b
          if (firstSeen === null) return route.fallback()
          await released
          return route.fallback()
        })
        await openSession(page, id)
        const aside = await openComments(page)
        await expect(aside).toContainText(`Y6 第一条 ${tag}`, {
          timeout: 30_000,
        })
        await expect
          .poll(() => firstSeen !== null, { timeout: 30_000 })
          .toBe(true)
        expect(Number(firstSeen.upTo), JSON.stringify(firstSeen)).toBe(
          Number(commentIds[0])
        )
      }
    )

    await point(
      "标已读还没到服务器时 eve 又留了第 2 条，alice 关掉留言栏，标已读随后才到",
      "留言栏开着时同事刚写的留言留不进来",
      async () => {
        commentIds.push(await eveComments(eve, id, `Y6 第二条 ${tag}`))
        await page
          .locator("[data-comments-sidebar]:visible")
          .first()
          .getByRole("button", { name: "关闭留言" })
          .click()
        await expect(
          page.locator("[data-comments-sidebar]:visible")
        ).toHaveCount(0, { timeout: 10_000 })
        const seenDone = page.waitForResponse(
          (r) =>
            r.url().includes("/api/cowork_team") &&
            parse(r.request().postData() || "")?.op === "comments_seen",
          { timeout: 30_000 }
        )
        release()
        await seenDone
        await page.unroute(TEAM)
      }
    )

    await point(
      "刷新后 alice 的收件箱里仍有这个会话「你的会话有 1 条新留言」（eve 刚留的第 2 条）",
      "收件箱标已读清掉了刚来的留言",
      async () => {
        await expect(async () => {
          const s = await team(page, ME.url, "summary")
          const row = (s.json?.commentUnread?.sessions ?? []).find(
            (x) => String(x.id) === String(id)
          )
          expect(row?.count, `summary：${s.body.slice(0, 300)}`).toBe(1)
        }).toPass({ timeout: 20_000, intervals: [1000, 2000] })
        await page.reload()
        await page.locator("[data-team-inbox-button]").first().click({
          timeout: 60_000,
        })
        const item = page.locator(
          `[data-team-inbox] [data-inbox-item="comment:alice/${id}"]`
        )
        await expect(item).toBeVisible({ timeout: 30_000 })
        await expect(item).toContainText("1 条新留言")
        await expect(item).toContainText(title)
      }
    )
    await shot(page, "Y6", "inbox-keeps-new-comment")
  } finally {
    release()
    await page.unroute(TEAM).catch(() => {})
    await page.keyboard.press("Escape").catch(() => {})
    await cleanup(page, id, commentIds)
    await eve
      .context()
      .close()
      .catch(() => {})
  }
})

test("Y7 交给智能体登记失败看得见、能重试", async ({ page, browser }) => {
  test.skip(
    !COWORK || !E.AIQA_EVE_PASSWORD,
    "只在现搭的真 Cowork 上走（要在 demo 里建会话分享给 eve，要 eve 的密码）"
  )
  test.setTimeout(240_000)
  watchPageErrors(page)
  const tag = uniq()
  const title = `Y7 交给智能体 ${tag}`
  const eve = await newPage(browser)
  const commentIds = []
  let id = 0
  let failed = 0
  try {
    await enterWorkspace(page)
    await enterAs(eve, "eve", E.AIQA_EVE_PASSWORD)

    await point(
      "alice 在 demo 里建一个会话分享给 eve，eve 在上面留了一条言",
      "分享给同事的会话上留不了言",
      async () => {
        id = await createSharedSession(page, title)
        commentIds.push(await eveComments(eve, id, `Y7 请看一下 ${tag}`))
      }
    )
    const cid = () => commentIds[0]
    const commentIn = (aside) => aside.locator(`[data-comment-id="${cid()}"]`)

    await point(
      "服务器登记失败一次：点「交给我的智能体」后按钮变成「已交给智能体」，旁边写「已放进排队区，登记没成功 · 重试」",
      "交给智能体后服务器登记失败，界面什么都不说",
      async () => {
        // 只让这条留言的第一次登记失败，之后的照常到服务器
        await page.route(TEAM, async (route) => {
          const b = parse(route.request().postData() || "")
          if (
            b?.op === "comment_forwarded" &&
            String(b?.commentId) === cid() &&
            failed === 0
          ) {
            failed++
            return route.fulfill({
              status: 500,
              contentType: "application/json",
              body: JSON.stringify({
                code: "internal",
                message: "测试拦下的登记",
              }),
            })
          }
          return route.fallback()
        })
        await openSession(page, id)
        const aside = await openComments(page)
        const comment = commentIn(aside)
        await expect(comment).toContainText(`Y7 请看一下 ${tag}`, {
          timeout: 30_000,
        })
        await comment.getByRole("button", { name: "交给我的智能体" }).click()
        await expect.poll(() => failed, { timeout: 15_000 }).toBe(1)
        const forwardButton = comment.locator("[data-comment-forward]")
        await expect(forwardButton).toHaveText("已交给智能体")
        await expect(forwardButton).toBeDisabled()
        const note = comment.locator("[data-comment-forward-unrecorded]")
        await expect(note).toBeVisible({ timeout: 15_000 })
        await expect(note).toContainText("已放进排队区，登记没成功")
        await expect(note.getByRole("button", { name: "重试登记" })).toHaveText(
          "重试"
        )
      }
    )
    await shot(page, "Y7", "forward-unrecorded")

    await point(
      "点「重试」后登记成功，提示消失，服务器记下了转交时间",
      "交给智能体登记失败后点重试没用",
      async () => {
        const aside = page.locator("[data-comments-sidebar]:visible").first()
        const comment = commentIn(aside)
        await comment.getByRole("button", { name: "重试登记" }).click()
        await expect(
          comment.locator("[data-comment-forward-unrecorded]")
        ).toHaveCount(0, { timeout: 15_000 })
        await page.unroute(TEAM)
        await expect(async () => {
          const r = await team(page, ME.url, "comments", {
            owner: "alice",
            id: String(id),
            after: 0,
          })
          const row = (r.json?.comments ?? []).find(
            (c) => String(c.id) === cid()
          )
          expect(
            typeof row?.forwardedAt,
            `comments：${r.body.slice(0, 300)}`
          ).toBe("string")
        }).toPass({ timeout: 15_000, intervals: [1000, 2000] })
      }
    )

    await point(
      "刷新后再打开留言栏，这条留言的按钮是「已交给智能体」、点不了，没有「登记没成功」",
      "交给智能体的留言刷新后又能再交一次",
      async () => {
        await page.reload()
        await openSession(page, id)
        const aside = await openComments(page)
        const comment = commentIn(aside)
        await expect(comment).toBeVisible({ timeout: 30_000 })
        const forwardButton = comment.locator("[data-comment-forward]")
        await expect(forwardButton).toHaveText("已交给智能体", {
          timeout: 15_000,
        })
        await expect(forwardButton).toBeDisabled()
        await expect(
          comment.locator("[data-comment-forward-unrecorded]")
        ).toHaveCount(0)
      }
    )
    await shot(page, "Y7", "forwarded-after-reload")
  } finally {
    await page.unroute(TEAM).catch(() => {})
    await cleanup(page, id, commentIds)
    await eve
      .context()
      .close()
      .catch(() => {})
  }
})
