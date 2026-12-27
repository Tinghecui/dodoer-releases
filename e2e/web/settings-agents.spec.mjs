// 智能体设置：J2 启用 / 禁用智能体、J3 自定义智能体（stories.md 的 J 节）、Q18 智能体页顶上的 AI 账户说明（#2993）。只用 alice，只在现搭的真 Cowork 上走。
// J2 在智能体页把一个内置智能体（不碰 Claude Code 和自定义的）禁用再启用，结束时按开始前的状态兜底改回去；
// J3 手动添加一个命令是假的自定义智能体（不需要能跑起来），看它出现在智能体列表和新会话的选择器里，再移除；
// 只删自己加的那一个（按注册表 ID 找），不清空列表（假智能体那边也会加自定义智能体）。
// 文件名排在 p0-* 前面：不改 alice 的外观、语言，智能体的启用状态和自定义智能体都在用例里改回原样。
import {
  test,
  expect,
  COWORK,
  ME,
  point,
  shot,
  enterWorkspace,
  api,
  watchPageErrors,
} from "./lib.mjs"

// 一条没过时 Playwright 换新进程重跑：名字取这一轮的种子，重跑时能找到并收拾上一次留下的
const SEED = (process.env.P0_SEED || "local")
  .toLowerCase()
  .replace(/[^a-z0-9]+/g, "-")
  .replace(/^-+|-+$/g, "")
  .slice(0, 24)
const CUSTOM_ID = `p0-j3-${SEED || "local"}`
const CUSTOM_NAME = `P0 J3 智能体 ${SEED || "local"}`
const CUSTOM_TYPE = `custom:${CUSTOM_ID}`

const json = (r) => {
  try {
    return JSON.parse(r.body)
  } catch {
    return null
  }
}

// 后端的智能体列表（[{ agent_type, name, enabled, … }]）；读不到给空列表
async function agentList(page) {
  const list = json(await api(page, ME.url, "acp_list_agents"))
  return Array.isArray(list) ? list : []
}
const agentEnabled = async (page, type) =>
  (await agentList(page)).find((a) => a.agent_type === type)?.enabled
// 存着的自定义智能体里有没有这个注册表 ID
async function hasCustom(page, id) {
  const list = json(await api(page, ME.url, "acp_list_custom_agents"))
  return (Array.isArray(list) ? list : []).some((a) => a.registryId === id)
}

// 打开智能体设置页并选中一个智能体（地址里带 ?agent= 时页面自己选中它）
async function openAgentSettings(page, type = "") {
  await page.goto(
    `${ME.url}/settings/agents${type ? `?agent=${encodeURIComponent(type)}` : ""}`
  )
  await expect(
    page.getByRole("button", { name: "添加自定义智能体" })
  ).toBeVisible({ timeout: 30_000 })
}
// 智能体列表里的那一行
const agentRow = (page, type) =>
  page.locator(`section[data-agent-type=${JSON.stringify(type)}]`)
// 那一行名字旁边的「已启用」绿点（只在启用时有）
const enabledDot = (page, type, name) =>
  agentRow(page, type).locator(
    `[aria-label=${JSON.stringify(`${name} 已启用`)}]`
  )
// 右边详情顶上的启用开关
const enableSwitch = (page, name) =>
  page.getByRole("switch", { name: `${name} 启用`, exact: true })

// 在侧栏项目上右键「新建会话」，开一个空会话标签页（不发消息就不落库），返回它的智能体选择器
async function openNewSession(page, name = "demo") {
  await page
    .locator("aside")
    .first()
    .getByText(name, { exact: true })
    .first()
    .click({ button: "right" })
  await page.getByRole("menuitem", { name: "新建会话" }).first().click()
  const selector = page.locator('[data-slot="agent-selector"]').last()
  await expect(selector).toBeVisible({ timeout: 30_000 })
  await expect(
    selector.locator('[data-slot="agent-pill"]').first()
  ).toBeVisible({ timeout: 30_000 })
  return selector
}
// 选择器里有没有这个名字：一排放不下的收在「更多 Agent」里，点开看一眼再关上
async function selectorHas(page, selector, name) {
  const pills = selector
    .locator('[data-slot="agent-pill"]')
    .filter({ hasText: name })
  if ((await pills.count()) > 0) return true
  const more = selector.locator('[data-slot="agent-selector-more"]')
  if ((await more.count()) === 0) return false
  await more.first().click()
  const options = page
    .locator('[data-slot="agent-option"]')
    .filter({ hasText: name })
  await page
    .locator('[data-slot="agent-option"]')
    .first()
    .waitFor({ timeout: 5_000 })
    .catch(() => {})
  const found = (await options.count()) > 0
  await page.keyboard.press("Escape")
  return found
}

test("J2 智能体启用与禁用", async ({ page }) => {
  test.skip(
    !COWORK,
    "只在现搭的真 Cowork 上走（会改服务器上智能体的启用状态，结束时改回去）"
  )
  watchPageErrors(page)
  let target = null
  try {
    await enterWorkspace(page)
    // 挑一个启用着的内置智能体（不碰 Claude Code：别的用例新建会话默认用它；不碰自定义的）
    const list = await agentList(page)
    const builtin = list.filter(
      (a) =>
        a.agent_type !== "claude_code" &&
        !String(a.agent_type).startsWith("custom:")
    )
    target = builtin.find((a) => a.enabled) || null
    expect(
      target,
      `智能体列表里没有启用着的内置智能体（Claude Code 除外）：${list
        .map((a) => `${a.agent_type}=${a.enabled}`)
        .join(", ")}`
    ).toBeTruthy()
    const { agent_type: type, name } = target
    await openAgentSettings(page, type)

    await point(
      `智能体页列表里 ${name} 带「已启用」绿点，右边的启用开关是开着的`,
      "智能体页的启用状态和服务器上的不一致",
      async () => {
        await expect(agentRow(page, type)).toBeVisible({ timeout: 20_000 })
        await expect(enabledDot(page, type, name)).toHaveCount(1)
        await expect(enableSwitch(page, name)).toHaveAttribute(
          "aria-checked",
          "true",
          { timeout: 20_000 }
        )
      }
    )

    await point(
      `点开关禁用 ${name}：开关关上，列表里的「已启用」绿点没了，刷新后还是禁用`,
      "智能体页禁用智能体后列表状态没跟着变或没保存",
      async () => {
        const sw = enableSwitch(page, name)
        await expect(sw).toBeEnabled({ timeout: 20_000 })
        await sw.click()
        await expect(sw).toHaveAttribute("aria-checked", "false", {
          timeout: 10_000,
        })
        await expect(enabledDot(page, type, name)).toHaveCount(0)
        await expect
          .poll(() => agentEnabled(page, type), { timeout: 15_000 })
          .toBe(false)
        await openAgentSettings(page, type)
        await expect(agentRow(page, type)).toBeVisible({ timeout: 20_000 })
        await expect(enableSwitch(page, name)).toHaveAttribute(
          "aria-checked",
          "false",
          { timeout: 20_000 }
        )
        await expect(enabledDot(page, type, name)).toHaveCount(0)
      }
    )

    await point(
      `再点开关启用 ${name}：开关打开，列表里的「已启用」绿点回来了，刷新后还是启用`,
      "智能体页重新启用智能体后列表状态没跟着变或没保存",
      async () => {
        const sw = enableSwitch(page, name)
        await expect(sw).toBeEnabled({ timeout: 20_000 })
        await sw.click()
        await expect(sw).toHaveAttribute("aria-checked", "true", {
          timeout: 10_000,
        })
        await expect(enabledDot(page, type, name)).toHaveCount(1)
        await expect
          .poll(() => agentEnabled(page, type), { timeout: 15_000 })
          .toBe(true)
        await openAgentSettings(page, type)
        await expect(enabledDot(page, type, name)).toHaveCount(1, {
          timeout: 20_000,
        })
      }
    )
    await shot(page, "J2", "agent-reenabled")
  } finally {
    // 没走完时兜底：服务器上还是禁用的，回智能体页把开关点回启用（开关只改启用状态，不动别的配置）
    if (
      target &&
      (await agentEnabled(page, target.agent_type).catch(() => true)) === false
    ) {
      await openAgentSettings(page, target.agent_type).catch(() => {})
      const sw = enableSwitch(page, target.name)
      if ((await sw.getAttribute("aria-checked").catch(() => "")) === "false")
        await sw.click().catch(() => {})
      await expect
        .poll(() => agentEnabled(page, target.agent_type), { timeout: 15_000 })
        .toBe(true)
        .catch(() => {})
    }
  }
})

test("J3 自定义智能体", async ({ page }) => {
  test.skip(
    !COWORK,
    "只在现搭的真 Cowork 上走（会在服务器上加一个自定义智能体，结束时删掉）"
  )
  watchPageErrors(page)
  try {
    await enterWorkspace(page)
    // 上一次没收拾掉的（重跑）先删掉
    if (await hasCustom(page, CUSTOM_ID))
      await api(page, ME.url, "acp_delete_custom_agent", {
        registryId: CUSTOM_ID,
        deleteTranscripts: false,
      })
    await openAgentSettings(page)

    await point(
      "「添加自定义智能体」里手动填 ID、名称和分发信息，点「添加智能体」后对话框关上，智能体列表里出现它",
      "手动添加自定义智能体后没出现在智能体列表里",
      async () => {
        await page.getByRole("button", { name: "添加自定义智能体" }).click()
        const d = page
          .getByRole("dialog")
          .filter({ hasText: "添加自定义智能体" })
        await expect(d).toBeVisible({ timeout: 10_000 })
        await d.getByRole("tab", { name: "手动填写" }).click()
        await d.locator("#custom-agent-id").fill(CUSTOM_ID)
        await d.locator("#custom-agent-name").fill(CUSTOM_NAME)
        // 假的 npx 包和命令：只存定义，不安装、不启动
        await d.locator("#custom-agent-spec").fill(
          JSON.stringify(
            {
              npx: {
                package: "p0-fake-acp-agent@0.0.0",
                args: ["--acp"],
                cmd: "p0-fake-acp-agent",
              },
            },
            null,
            2
          )
        )
        const save = d.getByRole("button", { name: "添加智能体", exact: true })
        await expect(save).toBeEnabled({ timeout: 10_000 })
        await save.click()
        await expect(d).toHaveCount(0, { timeout: 15_000 })
        const row = agentRow(page, CUSTOM_TYPE)
        await expect(row).toBeVisible({ timeout: 20_000 })
        await expect(row).toContainText(CUSTOM_NAME)
        expect(
          await hasCustom(page, CUSTOM_ID),
          "服务器上的自定义智能体里没有刚加的"
        ).toBe(true)
      }
    )

    await point(
      "新建会话时，智能体选择器里有刚加的自定义智能体",
      "新加的自定义智能体没出现在新会话的智能体选择器里",
      async () => {
        await page.goto(`${ME.url}/workspace`)
        const selector = await openNewSession(page)
        await expect
          .poll(() => selectorHas(page, selector, CUSTOM_NAME), {
            timeout: 20_000,
          })
          .toBe(true)
      }
    )

    await point(
      "智能体页选中它点「移除智能体」，确认框里再点「移除智能体」后，它从智能体列表里消失",
      "自定义智能体移除不了或移除后还在列表里",
      async () => {
        await openAgentSettings(page, CUSTOM_TYPE)
        await expect(agentRow(page, CUSTOM_TYPE)).toBeVisible({
          timeout: 20_000,
        })
        await page
          .getByRole("button", { name: "移除智能体", exact: true })
          .first()
          .click()
        const confirm = page.getByRole("alertdialog")
        await expect(confirm).toContainText(`确定移除 ${CUSTOM_NAME}`, {
          timeout: 10_000,
        })
        await confirm
          .getByRole("button", { name: "移除智能体", exact: true })
          .click()
        await expect(confirm).toHaveCount(0, { timeout: 15_000 })
        await expect(agentRow(page, CUSTOM_TYPE)).toHaveCount(0, {
          timeout: 20_000,
        })
        await expect
          .poll(() => hasCustom(page, CUSTOM_ID), { timeout: 15_000 })
          .toBe(false)
      }
    )

    await point(
      "移除以后，新会话的智能体选择器里也没有它了",
      "移除的自定义智能体还留在新会话的智能体选择器里",
      async () => {
        await page.goto(`${ME.url}/workspace`)
        const selector = await openNewSession(page)
        await expect
          .poll(() => selectorHas(page, selector, CUSTOM_NAME), {
            timeout: 20_000,
          })
          .toBe(false)
      }
    )
    await shot(page, "J3", "custom-agent-removed")
  } finally {
    // 只删自己加的那一个（按注册表 ID），不动别的自定义智能体
    if (await hasCustom(page, CUSTOM_ID).catch(() => false))
      await api(page, ME.url, "acp_delete_custom_agent", {
        registryId: CUSTOM_ID,
        deleteTranscripts: false,
      }).catch(() => {})
  }
})

// Q18（#2993、抢先版 7a）：门户模式下设置 → 智能体页顶上管 Claude Code、Codex、Grok 的 AI 账户。
// 控制面有 ai_accounts 能力（#3017）时是面板：三家各一个按钮，点开一家看到它的账户和「添加自定义网关」，
// Claude Code 那一栏带 ccr；控制面老（现搭的真 Cowork 装的是发了版的控制面）时照旧是去门户的说明，
// 点 Codex 新开的门户页落在 Codex 那一栏。只读：只展开、不切换不保存；新开的页面用完关掉。
test("Q18 智能体页管 AI 账户：有面板就在这里管，没有就一键去门户那一栏", async ({
  page,
}) => {
  test.skip(!COWORK, "只在现搭的真 Cowork 上走（要有门户）")
  watchPageErrors(page)
  await enterWorkspace(page)
  await openAgentSettings(page)
  const panel = page.getByTestId("cowork-ai-accounts")
  const notice = page.getByTestId("cowork-agent-accounts-notice")
  await expect(panel.or(notice)).toBeVisible({ timeout: 20_000 })
  if (await panel.isVisible()) await aiAccountsPanel(page, panel)
  else await portalNotice(page, notice)
})

// 面板上三家的按钮写着「Claude Code · 在用的账户名」
const toolButton = (panel, name) =>
  panel.getByRole("button", { name: new RegExp(`^${name} · `) })

async function aiAccountsPanel(page, panel) {
  await point(
    "智能体页顶上是 AI 账户面板，Claude Code、Codex、Grok 各一个按钮",
    "控制面有 ai_accounts 能力时智能体页顶上没有三家的 AI 账户按钮",
    async () => {
      await expect(panel).toContainText("AI 账户")
      for (const name of ["Claude Code", "Codex", "Grok"])
        await expect(toolButton(panel, name)).toBeVisible({ timeout: 20_000 })
    }
  )

  await point(
    "点 Codex 展开 Codex 那一栏，能添加自定义网关",
    "AI 账户面板点 Codex 没展开 Codex 的账户",
    async () => {
      await toolButton(panel, "Codex").click()
      await expect(toolButton(panel, "Codex")).toHaveAttribute(
        "aria-expanded",
        "true"
      )
      const codex = panel.getByTestId("cowork-ai-accounts-codex")
      await expect(codex).toBeVisible()
      await expect(
        codex.getByRole("button", { name: "添加自定义网关", exact: true })
      ).toBeVisible()
    }
  )

  await point(
    "点 Claude Code 换成 Claude Code 那一栏，下面带 ccr",
    "AI 账户面板点 Claude Code 没换过去，或者没有 ccr 那一块",
    async () => {
      await toolButton(panel, "Claude Code").click()
      await expect(panel.getByTestId("cowork-ai-accounts-codex")).toHaveCount(0)
      const ccr = panel.getByTestId("cowork-ai-accounts-ccr")
      await expect(ccr).toContainText("ccr（Claude 走中继）", {
        timeout: 20_000,
      })
      await expect(ccr).toContainText(/没装|已装/, { timeout: 20_000 })
    }
  )
  await shot(page, "Q18", "ai-accounts-panel")

  // 「去门户绑定」只在门户配了中继、自己还没绑时有
  const bind = panel.getByRole("button", { name: "去门户绑定", exact: true })
  if (!(await bind.isVisible())) return
  await point(
    "ccr 没绑定时点「去门户绑定」，新打开的页面地址以 #ai-accounts-claude 结尾",
    "AI 账户面板点「去门户绑定」时没落到门户 Claude 那一栏",
    async () => {
      const [w] = await Promise.all([
        page.context().waitForEvent("page", { timeout: 15_000 }),
        bind.click(),
      ])
      try {
        await expect
          .poll(() => w.url(), { timeout: 20_000 })
          .toMatch(/#ai-accounts-claude$/)
      } finally {
        await w.close().catch(() => {})
      }
    }
  )
}

async function portalNotice(page, notice) {
  await point(
    "智能体页顶上有「Claude Code、Codex、Grok 的 AI 账户由 CoTeam 管理」的说明，带 Claude Code、Codex、Grok 三个按钮",
    "门户模式下智能体页顶上没有说明 AI 账户由 CoTeam 管",
    async () => {
      await expect(notice).toBeVisible({ timeout: 20_000 })
      await expect(notice).toContainText(
        "Claude Code、Codex、Grok 的 AI 账户由 CoTeam 管理"
      )
      for (const name of ["Claude Code", "Codex", "Grok"])
        await expect(
          notice.getByRole("button", { name, exact: true })
        ).toBeVisible()
    }
  )
  await shot(page, "Q18", "agent-accounts-notice")

  await point(
    "点说明里的 Codex，新打开的页面地址以 #ai-accounts-codex 结尾",
    "智能体页点 Codex 去门户时没落到 Codex 那一栏",
    async () => {
      const [w] = await Promise.all([
        page.context().waitForEvent("page", { timeout: 15_000 }),
        notice.getByRole("button", { name: "Codex", exact: true }).click(),
      ])
      try {
        await expect
          .poll(() => w.url(), { timeout: 20_000 })
          .toMatch(/#ai-accounts-codex$/)
      } finally {
        await w.close().catch(() => {})
      }
    }
  )
}
