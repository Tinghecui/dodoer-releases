// P0 固定脚本的 Playwright 配置（run.sh 的 s_p0 拷到 $W/pw/p0 下、在 $W/pw 里跑；那里装着和 Playwright MCP 同一版本的 @playwright/test，浏览器是同一份）。
// 一个进程按文件名顺序一条一条跑（几条故事共用 alice 的环境，并发会互相踩）；没过的重跑一次，第二次过了算「不稳」（p0.mjs 记下来，不算问题）。
// 没过的留截图和 trace（trace 里有输入的密码：验收机的密码是长期的，所以验收机上不留 trace）。
import { defineConfig } from "@playwright/test"

const out = process.env.P0_OUT || "/tmp/p0-out"
const verify = process.env.P0_MODE === "verify"

export default defineConfig({
  testDir: ".",
  // 12-03 起 e2e/web/ 下所有 *.spec.mjs；按文件名顺序跑，新文件要自己收拾、不改 alice 的全局设置（会影响后面的 p0-* 那几条）
  testMatch: /\.spec\.mjs$/,
  fullyParallel: false,
  workers: 1,
  retries: 1,
  timeout: 180_000,
  expect: { timeout: 15_000 },
  outputDir: `${out}/results`,
  reporter: [["json", { outputFile: `${out}/report.json` }], ["list"]],
  use: {
    headless: true,
    ignoreHTTPSErrors: true,
    // 「跟随系统」时界面就是中文，不用先去设置里切语言（测试员的浏览器是 en-US，要先切）
    locale: "zh-CN",
    viewport: { width: 1280, height: 800 },
    actionTimeout: 10_000,
    navigationTimeout: 30_000,
    screenshot: "only-on-failure",
    trace: verify ? "off" : "retain-on-failure",
  },
})
