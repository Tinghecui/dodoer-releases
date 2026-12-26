// 安全：已保存的模型密钥只发往这个服务商自己保存的地址（#2307）。
// S13 建一个假的 Claude Code 供应商（地址、密钥都是编的，.invalid 域名连不上），在设置页打开编辑，
// 把地址改成别的主机、密钥框留空，打开「从供应商的模型中选择」，应当提示地址和已保存的不一致；
// 直接调接口也一样被拒，回的内容里没有密钥。结束时删掉自己建的供应商（按名字前缀找，重跑也能收拾上一次的）。
import { test, expect, ME, point, shot, enterWorkspace, api } from "../lib.mjs"

// 一条没过时 Playwright 换新进程重跑：名字和假 key 取这一轮的种子，不每次随机
const SEED = process.env.P0_SEED || "local"
const PROVIDER = `S13 供应商 ${SEED}`
const FAKE_KEY = `sk-s13-fake-${SEED}-5566`
const SAVED_URL = "https://api.s13-saved.invalid/v1"
const OTHER_URL = "https://elsewhere.s13-other.invalid/v1"
const MISMATCH = "地址和已保存的不一致"

const json = (r) => {
  try {
    return JSON.parse(r.body)
  } catch {
    return null
  }
}
async function mine(page) {
  const list = json(await api(page, ME.url, "list_model_providers"))
  return (Array.isArray(list) ? list : list?.providers || []).filter((p) =>
    String(p.name || "").startsWith(PROVIDER)
  )
}
async function cleanup(page) {
  for (const p of await mine(page))
    await api(page, ME.url, "delete_model_provider", { id: p.id })
}

test("S13 已保存密钥不发往别的地址", async ({ page }) => {
  await enterWorkspace(page)
  await cleanup(page)
  const created = json(
    await api(page, ME.url, "create_model_provider", {
      name: PROVIDER,
      apiUrl: SAVED_URL,
      apiKey: FAKE_KEY,
      agentType: "claude_code",
      model: null,
    })
  )
  expect(created?.id, "建不了假的模型供应商").toBeTruthy()
  try {
    await point(
      "设置页把地址改成别的主机、不填密钥去取模型列表，提示地址和已保存的不一致",
      "改了供应商地址后用已保存的密钥取模型列表没有提示地址不一致",
      async () => {
        await page.goto(`${ME.url}/settings/agents?tab=providers`)
        const row = page
          .locator("div.rounded-md.border")
          .filter({ hasText: PROVIDER })
          .first()
        await expect(row).toBeVisible({ timeout: 20_000 })
        await row.getByRole("button").first().click()
        const d = page.getByRole("dialog").last()
        await expect(d).toBeVisible({ timeout: 10_000 })
        await d.locator("#edit-mp-url").fill(OTHER_URL)
        await expect(d.locator("#edit-mp-key")).toHaveValue("")
        await d
          .getByRole("button", { name: "从供应商的模型中选择" })
          .first()
          .click()
        await expect(page.getByText(MISMATCH).first()).toBeVisible({
          timeout: 20_000,
        })
        await shot(page, "S13", "mismatch")
        await page.keyboard.press("Escape")
      }
    )
    await point(
      "直接调接口用已保存的密钥请求别的地址被拒（key_host_mismatch），回的内容里没有密钥",
      "已保存的模型密钥能被发往别的地址",
      async () => {
        const r = await api(page, ME.url, "list_provider_models", {
          params: {
            protocol: "anthropic",
            baseUrl: OTHER_URL,
            keySource: {
              kind: "provider",
              providerId: created.id,
              apiKey: "",
            },
            keyHeader: "bearer",
          },
        })
        expect(r.status).not.toBe(200)
        expect(r.body).toContain("key_host_mismatch")
        expect(r.body).not.toContain(FAKE_KEY)
      }
    )
  } finally {
    await cleanup(page)
  }
})
