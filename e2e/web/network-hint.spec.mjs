// 网络和服务器拒绝时的提示：W12 接口被封时显示服务器的说明，W13 首页登录检查不回时显示加载画面（stories.md 的 W 节）。
// 不靠真服务器回 403：用 page.route 只在这个浏览器页面里把「日志文件列表」这个读接口换成门户 nginx 那种带说明的 403，
// 服务器上什么都没改，用例结束时撤掉拦截。不改 alice 的设置、不写文件，验收机和 PR 快测上也能走。
import {
  test,
  expect,
  COWORK,
  VERIFY,
  BARE,
  ME,
  point,
  shot,
  enterWorkspace,
} from "./lib.mjs"

// 门户 nginx 给接口的说明格式：{"error":{"code":…,"message":…}}
const MESSAGE = "测试用的说明：这个网络地址被暂时封禁"
const BODY = JSON.stringify({ error: { code: "forbidden", message: MESSAGE } })

test(
  "W12 接口被封时显示服务器的说明",
  { tag: ["@smoke-readonly", "@pr"] },
  async ({ page }) => {
    test.skip(
      !COWORK && !VERIFY && !BARE,
      "只在真 Cowork、验收机和 PR 快测上走"
    )
    await enterWorkspace(page)
    // 设置 → 日志：网页版打开时会读日志文件列表，读不到就在顶部红框和文件那一栏写「加载失败：原因」
    const pattern = "**/api/list_log_files"
    await page.route(pattern, (route) =>
      route.fulfill({
        status: 403,
        contentType: "application/json",
        body: BODY,
      })
    )
    try {
      await point(
        "日志文件列表被拒（403）时，页面上显示服务器给的那句说明",
        "接口被封时页面上没有显示服务器给的说明",
        async () => {
          await page.goto(`${ME.url}/settings/logs`)
          await expect(page.getByText(MESSAGE).first()).toBeVisible({
            timeout: 30_000,
          })
        }
      )
      await point(
        "页面上不出现响应体的 JSON 原文",
        "接口被封时页面上显示了一串 JSON 原文",
        async () => {
          // 只看报错的地方（顶部红框）：页面下面的日志记录里本来就可能有 JSON 和英文单词
          const alert = page.getByRole("alert").filter({ hasText: MESSAGE })
          await expect(alert.first()).toBeVisible()
          const text = await alert.first().innerText()
          expect(text).not.toContain('"error"')
          expect(text).not.toContain('"code"')
          expect(text).not.toContain("forbidden")
          await expect(page.getByText(BODY)).toHaveCount(0)
        }
      )
      await shot(page, "W12", "forbidden-message")
    } finally {
      await page.unroute(pattern).catch(() => {})
    }
  }
)

// W13：服务器收了首页的登录检查却一直不回时，首页不能是一片空白。
// 用 page.route 把 /api/health 拦住不回（只在这个浏览器页面里），首页应一直显示启动加载画面（data-codeg-boot="loading"，
// 和 iOS 壳的约定），8 秒超时后照旧进工作区，令牌不清。拦截也会挡住工作区里的连接检查，所以撤拦截放 finally，
// 「恢复正常」的断言在撤掉以后做。
test(
  "W13 首页登录检查不回时显示加载画面、超时后进工作区",
  { tag: ["@smoke-readonly", "@pr"] },
  async ({ page }) => {
    test.skip(
      !COWORK && !VERIFY && !BARE,
      "只在真 Cowork、验收机和 PR 快测上走"
    )
    // 先正常进一次工作区，浏览器里记下令牌
    await enterWorkspace(page)
    const readToken = () =>
      page.evaluate(() => localStorage.getItem("codeg_token")).catch(() => null)
    // 门户模式下刚进工作区时令牌可能还是空的（首页没跑完单点登录就进了工作区，A2 记过同一竞态）。
    // 令牌为空时拦住 /api/health 再开首页会走「没有令牌」那条路、跳去登录页，测不到带令牌的超时：
    // 先不拦截打开一次首页，等它走完单点登录回到工作区、令牌写好再记
    if (!(await readToken())) {
      await page.goto(`${ME.url}/`)
      await page.waitForURL(/\/workspace/, { timeout: 20_000 })
      await expect.poll(readToken, { timeout: 15_000 }).not.toBeNull()
    }
    const tokenBefore = await readToken()
    expect(tokenBefore, "拦截前浏览器里要记着令牌").toBeTruthy()
    const pattern = "**/api/health"
    // 不 fulfill、不 continue：请求一直挂着，像服务器收了不回
    await page.route(pattern, () => {})
    try {
      await point(
        "登录检查不回时，首页显示加载画面（转圈加产品名），不是空白",
        "首页登录检查不回时页面一片空白、没有加载画面",
        async () => {
          // 语言包没加载完时外层本来就显示加载画面：等首页真的发出了被拦住的登录检查，再断言加载画面还在
          const healthSent = page.waitForRequest(
            (req) => new URL(req.url()).pathname === "/api/health",
            { timeout: 10_000 }
          )
          await page.goto(`${ME.url}/`, { waitUntil: "commit" })
          await healthSent
          await expect(page.locator('[data-codeg-boot="loading"]')).toBeVisible(
            { timeout: 5_000 }
          )
        }
      )
      await shot(page, "W13", "boot-loading")
      await point(
        "登录检查超时（8 秒）后自己进到工作区",
        "首页登录检查不回时一直停在首页、不进工作区",
        async () => {
          await page.waitForURL(/\/workspace/, { timeout: 12_000 })
        }
      )
      await point(
        "超时后记着的登录还在",
        "首页登录检查超时后令牌被清掉了",
        async () => {
          expect(await readToken()).toBe(tokenBefore)
          expect(page.url()).not.toMatch(/\/login/)
        }
      )
    } finally {
      await page.unroute(pattern).catch(() => {})
    }
    await point(
      "撤掉拦截后工作区恢复正常",
      "首页登录检查超时进工作区后，网络恢复了工作区也不正常",
      async () => {
        await page.reload()
        await expect(page.locator("aside").first()).toContainText("demo", {
          timeout: 30_000,
        })
      }
    )
  }
)
