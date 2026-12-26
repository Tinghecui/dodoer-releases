// P0 固定脚本：设置和敏感信息（stories.md 的 J1 J4 Q10 O9），加上手机上设置页的返回（W14）。改了的设置测完改回原样；J4 建的假供应商 O9 查完删掉。
import {
  test,
  expect,
  E,
  COWORK,
  VERIFY,
  BARE,
  ME,
  point,
  shot,
  enterWorkspace,
  api,
  bodyText,
} from "./lib.mjs"

// 不用 serial：前一条没过时后面的照样跑（serial 会整串跳过）。一条没过时 Playwright 换一个新进程接着跑，模块会重新求值，
// 所以名字和假 key 不能每次随机，取 s_p0 给的这一轮的种子
const SEED = process.env.P0_SEED || "local"
const FAKE_KEY = `sk-p0-fake-${SEED}-7788`
const PROVIDER = `P0 J4 供应商 ${SEED}`
const providers = async (page) => {
  const r = await api(page, ME.url, "list_model_providers")
  let list = []
  try {
    list = JSON.parse(r.body)
  } catch {}
  return { ...r, list: Array.isArray(list) ? list : list.providers || [] }
}
const keyFields = (p) =>
  Object.entries(p || {}).filter(
    ([k, v]) => /key/i.test(k) && typeof v === "string"
  )

// Radix 的下拉框：点开第 i 个 combobox，选名字匹配的那一项；返回原来显示的文字
async function pick(page, i, option) {
  const box = page.getByRole("combobox").nth(i)
  const was = (await box.innerText()).trim()
  await box.click()
  await page.getByRole("option", { name: option }).first().click()
  return was
}

// 外观页上的下拉框，从上往下：语言在最上面，然后是主题
const LANGUAGE = 0
const THEME = 1

test("J1 通用与外观", { tag: "@pr" }, async ({ page }) => {
  test.skip(!COWORK && !VERIFY && !BARE, "只在真 Cowork、验收机和 PR 快测上走")
  await enterWorkspace(page)
  let theme = "",
    lang = ""
  try {
    await page.goto(`${ME.url}/settings/appearance`)
    await point("外观切成深色，马上生效", "外观切深色后没有生效", async () => {
      await expect(page.getByRole("combobox").first()).toBeVisible({
        timeout: 20_000,
      })
      theme = await pick(page, THEME, "深色")
      await expect
        .poll(
          () =>
            page
              .evaluate(() => document.documentElement.className)
              .catch(() => ""),
          { timeout: 5_000 }
        )
        .toMatch(/\bdark\b/)
    })
    await point(
      "刷新后还是深色，别的页面（设置、工作区）也是深色",
      "外观改成深色后刷新或换页面没保留",
      async () => {
        await page.reload()
        await expect
          .poll(
            () =>
              page
                .evaluate(() => document.documentElement.className)
                .catch(() => ""),
            { timeout: 15_000 }
          )
          .toMatch(/\bdark\b/)
        await page.goto(`${ME.url}/workspace`)
        await expect
          .poll(
            () =>
              page
                .evaluate(() => document.documentElement.className)
                .catch(() => ""),
            { timeout: 15_000 }
          )
          .toMatch(/\bdark\b/)
      }
    )
    await page.goto(`${ME.url}/settings/appearance`)
    await point(
      "语言切成英语，界面马上变英文",
      "切换界面语言后没有生效",
      async () => {
        await expect(page.getByRole("combobox").first()).toBeVisible({
          timeout: 20_000,
        })
        lang = await pick(page, LANGUAGE, /^(英语|English)$/)
        await expect
          .poll(
            () =>
              page
                .evaluate(() => document.documentElement.lang)
                .catch(() => ""),
            { timeout: 10_000 }
          )
          .toMatch(/^en/)
        await expect(page.getByText("App language").first()).toBeVisible({
          timeout: 10_000,
        })
      }
    )
    await point("刷新后还是英文", "切换的界面语言刷新后没保留", async () => {
      await page.reload()
      await expect
        .poll(
          () =>
            page.evaluate(() => document.documentElement.lang).catch(() => ""),
          { timeout: 15_000 }
        )
        .toMatch(/^en/)
    })
    await shot(page, "J1", "dark-english")
  } finally {
    // 改回原样（原来显示的文字是切换前那种语言的；英文界面下「跟随系统」叫 Follow System）
    const back = {
      跟随系统: /^(跟随系统|Follow System)$/,
      简体中文: /^(简体中文|Simplified Chinese)$/,
    }
    if (lang) {
      await page.goto(`${ME.url}/settings/appearance`).catch(() => {})
      await pick(page, LANGUAGE, back[lang] || lang).catch(() => {})
    }
    if (theme) {
      await page.goto(`${ME.url}/settings/appearance`).catch(() => {})
      const t = {
        跟随系统: /^(跟随系统|Follow System|System)$/,
        浅色: /^(浅色|Light)$/,
      }
      await pick(page, THEME, t[theme] || theme).catch(() => {})
    }
  }
})

test("J4 模型提供商密钥遮蔽", async ({ page }) => {
  test.skip(!COWORK && !VERIFY, "只在真 Cowork 和验收机上走")
  await enterWorkspace(page)
  await page.goto(`${ME.url}/settings/agents?tab=providers`)
  await point(
    "新建供应商填 key 保存成功，出现在列表里",
    "新建模型供应商保存不了",
    async () => {
      await page.getByRole("button", { name: "添加供应商" }).first().click()
      const d = page.getByRole("dialog").last()
      await d.locator("#add-mp-name").fill(PROVIDER)
      await d.locator("#add-mp-url").fill("https://api.p0-fake.invalid/v1")
      await d.locator("#add-mp-key").fill(FAKE_KEY)
      await d.getByRole("button", { name: "创建" }).click()
      await expect(page.getByRole("dialog")).toHaveCount(0, { timeout: 15_000 })
      await expect(page.getByText(PROVIDER).first()).toBeVisible({
        timeout: 15_000,
      })
    }
  )
  await point(
    "接口返回里没有明文 key，是遮住的",
    "模型供应商接口返回了 API key 明文",
    async () => {
      const r = await providers(page)
      expect(r.status).toBe(200)
      expect(r.body).not.toContain(FAKE_KEY)
      const p = r.list.find((x) => x.name === PROVIDER)
      expect(p, "列表里没找到刚建的供应商").toBeTruthy()
      expect(keyFields(p).some(([, v]) => v.length > 0)).toBe(true)
    }
  )
  await point(
    "刷新后页面上也看不到明文 key",
    "模型供应商页面上显示了 API key 明文",
    async () => {
      await page.reload()
      await expect(page.getByText(PROVIDER).first()).toBeVisible({
        timeout: 20_000,
      })
      expect(await bodyText(page)).not.toContain(FAKE_KEY)
      expect(
        await page.evaluate(
          (k) =>
            [...document.querySelectorAll("input")].some((i) => i.value === k),
          FAKE_KEY
        )
      ).toBe(false)
    }
  )
  await shot(page, "J4", "masked")
})

test("Q10 门户模式遮蔽密钥：只改名字 key 不被冲掉", async ({ page }) => {
  test.skip(!COWORK, "只在现搭的真 Cowork 上走")
  await enterWorkspace(page)
  await page.goto(`${ME.url}/settings/agents?tab=providers`)
  const masked = async () => {
    const r = await providers(page)
    expect(r.status, "list_model_providers 的状态码").toBe(200)
    return keyFields(r.list.find((x) => x.name.startsWith(PROVIDER)))
  }
  const before = await masked()
  test.skip(!before.length, "J4 建的供应商不在（J4 没过），这条交给测试员")
  const sent = []
  page.on("request", (r) => {
    if (/update_model_provider/.test(r.url())) sent.push(r.postData() || "")
  })
  await point(
    "打开编辑，key 框里不是明文",
    "编辑模型供应商时 key 框显示明文",
    async () => {
      const row = page
        .locator("div")
        .filter({ hasText: new RegExp(`^${PROVIDER}`) })
        .filter({ has: page.locator("button") })
        .last()
      await row.locator("button").first().click()
      const d = page.getByRole("dialog").last()
      await expect(d).toBeVisible({ timeout: 10_000 })
      expect(
        await d.evaluate(
          (el, k) =>
            [...el.querySelectorAll("input")].some((i) => i.value === k),
          FAKE_KEY
        )
      ).toBe(false)
    }
  )
  await point(
    "只改名字保存，请求里没有把星号当 key 发回去",
    "只改供应商名字保存时把遮住的 key 写回去了",
    async () => {
      const d = page.getByRole("dialog").last()
      await d.locator("input[id*=name]").first().fill(`${PROVIDER} 改名`)
      await d.getByRole("button", { name: /保存/ }).click()
      await expect(page.getByRole("dialog")).toHaveCount(0, { timeout: 15_000 })
      await expect
        .poll(() => sent.length, { timeout: 10_000 })
        .toBeGreaterThan(0)
      for (const s of sent) expect(s).not.toMatch(/\*{4,}|•{4,}/)
    }
  )
  await point(
    "刷新后 key 还在（仍是遮住的，不是空）",
    "只改供应商名字后 key 被冲掉了",
    async () => {
      await page.reload()
      await expect(page.getByText(`${PROVIDER} 改名`).first()).toBeVisible({
        timeout: 20_000,
      })
      const after = await masked()
      expect(after.some(([, v]) => v.length > 0)).toBe(true)
    }
  )
  await shot(page, "Q10", "renamed")
})

test("O9 敏感信息不外露", { tag: "@smoke-readonly" }, async ({ page }) => {
  test.skip(!COWORK && !VERIFY, "只在真 Cowork 和验收机上走")
  // 这一轮的密码、令牌，加上 J4 填的假 key：哪一个出现在接口响应、日志页、页面上都算外露
  const secrets = [
    FAKE_KEY,
    E.AIQA_API_TOKEN,
    E.AIQA_ADMIN_PASSWORD,
    E.AIQA_ALICE_PASSWORD,
    E.AIQA_BOB_INITIAL_PASSWORD,
    E.AIQA_CAROL_PASSWORD,
    E.AIQA_EVE_PASSWORD,
    ME.password,
  ].filter((s) => typeof s === "string" && s.length >= 8)
  const hits = []
  const scan = (where, text) => {
    for (const s of secrets)
      if (text.includes(s))
        hits.push(`${where}（第 ${secrets.indexOf(s) + 1} 个）`)
  }
  page.on("response", async (r) => {
    if (!/\/api\//.test(r.url())) return
    try {
      scan(`接口 ${new URL(r.url()).pathname}`, await r.text())
    } catch {}
  })
  await enterWorkspace(page)
  await point(
    "走一遍工作区和设置页，接口响应和页面上都没有密码、令牌、key 明文",
    "接口响应或页面上出现了密码、令牌或 API key 明文",
    async () => {
      for (const p of [
        "/workspace",
        "/settings/agents?tab=providers",
        "/settings/logs",
        "/settings/terminal",
        "/settings/data",
        "/settings/web-service",
        "/settings/agents",
      ]) {
        await page.goto(`${ME.url}${p}`)
        await page
          .waitForLoadState("networkidle", { timeout: 15_000 })
          .catch(() => {})
        scan(`页面 ${p}`, await bodyText(page))
      }
      for (const name of [
        "list_model_providers",
        "get_recent_logs",
        "list_open_folder_details",
        "list_all_conversations",
        "acp_list_agents",
      ]) {
        const r = await api(page, ME.url, name)
        scan(`接口 ${name}`, r.body)
      }
      const ls = await page.evaluate(() =>
        Object.entries(localStorage)
          .map(([k, v]) => `${k}=${v}`)
          .join("\n")
      )
      scan("localStorage", ls)
      expect(hits, hits.join("；")).toEqual([])
    }
  )
  await shot(page, "O9", "logs")
  // 收拾 J4、Q10 建的假供应商
  for (const p of (await providers(page)).list.filter((x) =>
    String(x.name || "").startsWith(PROVIDER)
  ))
    await api(page, ME.url, "delete_model_provider", { id: p.id })
})

// W14（#2740）：手机上在当前页打开的设置里切分类不加浏览器历史，「返回」按一下就回到工作区；
// 打开设置的地址在前端算，不再问 /api/open_settings_window。只看、只切页面，不改任何设置。
test("W14 手机上返回一下就出设置", async ({ page }) => {
  test.skip(!COWORK && !VERIFY && !BARE, "只在真 Cowork、验收机和 PR 快测上走")
  await enterWorkspace(page)
  // 手机宽度：设置在当前页打开，导航在抽屉里
  await page.setViewportSize({ width: 390, height: 844 })
  await page.goto(`${ME.url}/workspace`)
  const openSettings = page.getByRole("button", {
    name: /^(打开设置|Open Settings)$/,
  })
  const back = page.getByRole("button", { name: /^(返回|Back)$/ }).first()
  await point(
    "点设置按钮进到设置页",
    "手机上点设置按钮进不了设置",
    async () => {
      await openSettings.first().click()
      await page.waitForURL(/\/settings\//, { timeout: 20_000 })
    }
  )
  await point(
    "左边连点 4 个分类，浏览器历史不增加，地址跟着变",
    "手机上设置里每切一个分类就多一条浏览器历史",
    async () => {
      const before = await page.evaluate(() => history.length)
      for (const [name, path] of [
        [/^(终端和网络|Terminal & network)$/, "/settings/terminal"],
        [/^(数据与同步|Data & sync)$/, "/settings/data"],
        [/^(智能体|Agents)$/, "/settings/agents"],
        [/^(外观|Appearance)$/, "/settings/appearance"],
      ]) {
        // 导航抽屉的按钮紧挨着返回按钮
        await back.locator("xpath=following-sibling::button[1]").click()
        await page.getByRole("dialog").getByRole("button", { name }).click()
        await page.waitForURL((u) => u.pathname === path, { timeout: 15_000 })
      }
      expect(await page.evaluate(() => history.length)).toBe(before)
    }
  )
  await point(
    "按一次「返回」就回到工作区",
    "手机上设置里按返回只退回上一个分类、出不去设置",
    async () => {
      await back.click()
      await page.waitForURL(/\/workspace/, { timeout: 15_000 })
    }
  )
  const asked = []
  page.on("request", (r) => {
    if (/\/api\/open_settings_window/.test(r.url())) asked.push(r.url())
  })
  await point(
    "再点设置，不请求 /api/open_settings_window 就进到设置页",
    "手机上打开设置还要先等服务器返回地址",
    async () => {
      await openSettings.first().click()
      await page.waitForURL(/\/settings\//, { timeout: 20_000 })
      expect(asked).toEqual([])
    }
  )
  await shot(page, "W14", "settings-back")
  // 收拾：回到工作区
  await back.click().catch(() => {})
})
