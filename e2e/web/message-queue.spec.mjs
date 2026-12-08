// 排队消息（stories.md 的 C 节，#2745）：智能体在忙时排着的消息存在服务端，刷新页面不丢、
// 不再标成「发送失败」，这一轮结束后由服务端按顺序各发一次；另开一个页面看到同一份排队区。
// 要智能体回话：用假智能体的「慢回合」剧本（每 5 秒输出一行、共 6 行）。仓库里还没有假智能体
// （e2e/fake-agent/，.cowork/journal/2026-12-03-e2e-strategy-decisions.md 的 B2 还在做），
// 所以先标 test.fixme：用例照写，假智能体到了以后去掉 fixme、把剧本名对上。
// 用例自己新建一个会话，结束时删掉。
import {
  test,
  expect,
  COWORK,
  ME,
  point,
  shot,
  enterWorkspace,
  api,
} from "./lib.mjs"

// 一条没过时 Playwright 换新进程重跑：消息带上时间，免得和重跑前那次撞上
const uniq = () => Date.now().toString(36).slice(-5)
const json = (r) => {
  try {
    return JSON.parse(r.body)
  } catch {
    return null
  }
}

// 假智能体的剧本名（到时候按 e2e/fake-agent/ 里的实际名字改）
const SLOW_TURN = "慢回合"

// 在侧栏 demo 项目上右键「新建会话」，开一个空会话标签页
async function openNewConversation(page) {
  await page
    .locator("aside")
    .first()
    .getByText("demo", { exact: true })
    .first()
    .click({ button: "right" })
  await page.getByRole("menuitem", { name: "新建会话" }).first().click()
}

// 会话输入框里打一句、回车发出
async function send(page, text) {
  const box = page.getByRole("textbox").last()
  await box.fill(text)
  await box.press("Enter")
}

// 排队区（输入框上面那一块）里的每一条
const queueItems = (page) => page.locator("[data-queue-item]")

test("C24 排队消息刷新后自动续发", async ({ page, context }) => {
  test.fixme(
    true,
    "仓库里还没有假智能体（e2e/fake-agent/）和「慢回合」剧本，等 B2 做完再打开"
  )
  test.skip(!COWORK, "只在现搭的真 Cowork 上走（要新建会话、让智能体回话）")
  test.setTimeout(180_000)
  const tag = uniq()
  const first = `排队一 ${tag}`
  const second = `排队二 ${tag}`
  let conversationId = null

  try {
    await enterWorkspace(page)
    await openNewConversation(page)
    // 开一轮要 30 秒的回合
    await send(page, `请按剧本「${SLOW_TURN}」回复 ${tag}`)
    await expect(page.getByText(`${SLOW_TURN}`).first()).toBeVisible({
      timeout: 30_000,
    })
    conversationId = Number(new URL(page.url()).searchParams.get("id")) || null

    await point(
      "智能体在跑时发的两句进了排队区｜回合进行中发的消息没有进排队区",
      async () => {
        await send(page, first)
        await send(page, second)
        await expect(queueItems(page)).toContainText([first, second], {
          timeout: 10_000,
        })
      }
    )

    await page.reload()
    await point(
      "刷新后两句还在排队区、是排队中，没有「不会自动续发」｜刷新后排队消息丢了或变成发送失败",
      async () => {
        await expect(queueItems(page)).toContainText([first, second], {
          timeout: 30_000,
        })
        await expect(page.getByText("不会自动续发")).toHaveCount(0)
        await expect(page.locator("[data-queue-failed]")).toHaveCount(0)
      }
    )

    // 另开一个页面打开同一会话：看到同一份排队区
    const other = await context.newPage()
    await other.goto(page.url())
    await point(
      "另一个页面打开同一会话，排队区一样｜两个页面看到的排队区不一样",
      async () => {
        await expect(queueItems(other)).toContainText([first, second], {
          timeout: 30_000,
        })
      }
    )

    await point(
      "这一轮结束后两句按顺序各发出一次、各有回复｜回合结束后排队消息没有自动发出，或者发了两遍",
      async () => {
        await expect(queueItems(page)).toHaveCount(0, { timeout: 120_000 })
        const userMessages = page.getByText(new RegExp(`排队[一二] ${tag}`))
        await expect(userMessages).toHaveCount(2, { timeout: 60_000 })
        const order = await userMessages.allInnerTexts()
        expect(order[0]).toContain(first)
        expect(order[1]).toContain(second)
      }
    )

    await point(
      "另一个页面上也只出现一次，没有多发｜多开一个页面后排队消息被多发了一遍",
      async () => {
        await expect(
          other.getByText(new RegExp(`排队[一二] ${tag}`))
        ).toHaveCount(2, { timeout: 60_000 })
        if (conversationId != null) {
          const left = json(
            await api(page, ME.url, "list_message_queue", { conversationId })
          )
          expect(Array.isArray(left) ? left.length : 0).toBe(0)
        }
      }
    )
    await shot(page, "C24", "排队消息续发")
    await other.close()
  } finally {
    if (conversationId != null)
      await api(page, ME.url, "delete_conversation", {
        conversationId,
      }).catch(() => {})
  }
})
