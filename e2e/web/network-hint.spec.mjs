// 网络和服务器拒绝时的提示：W12 接口被封时显示服务器的说明（stories.md 的 W 节）。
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
