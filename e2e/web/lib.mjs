// P0 固定脚本（design.md「P0 固定脚本」）共用的东西：读这一轮的 aiqa.env、门户登录、验收点（point）、截图。
// 测试文件在 GitHub 的机器上由 .cowork/ai-qa/run.sh 的 s_p0 拷到 $W/pw/p0 下跑（那里有 node_modules），不在仓库里直接跑。
// 结果怎么并进一轮（collect、merge）在 .cowork/ai-qa/p0/p0.mjs，不在这里。
import { test, expect } from "@playwright/test"
import { readFileSync, writeFileSync, existsSync, mkdirSync } from "node:fs"
import { join } from "node:path"

export { test, expect }

const readEnv = (f) =>
  Object.fromEntries(
    readFileSync(f, "utf8")
      .split("\n")
      .filter((l) => l.includes("="))
      .map((l) => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1)])
  )

// AIQA_ENV_FILE = 这一轮的 aiqa.env（seed-cowork.sh 或 run.sh 的 s_verify 写的）
export const E =
  process.env.AIQA_ENV_FILE && existsSync(process.env.AIQA_ENV_FILE)
    ? readEnv(process.env.AIQA_ENV_FILE)
    : {}
export const MODE = E.AIQA_MODE || ""
export const COWORK = MODE === "cowork"
export const VERIFY = MODE === "verify"
// 裸 codeg-server（PR 上的快测，e2e/serve.sh 起的）：没有门户，用 /login?token= 登录，接口带 Bearer；用例打 @pr 标签的才在这里跑
export const BARE = MODE === "bare"
const SHOTS = E.AIQA_SHOTS_DIR || process.env.P0_OUT || "/tmp"
// 脚本留给后面测试员的话（比如 bob 改成了什么密码）：s_p0 读了写进测试员的提示词，不进产物
const NOTES_FILE = process.env.P0_ENV_NOTES || ""

// 这一段以谁的身份测：现搭的真 Cowork 是 alice；验收机用分给第 1 段的测试员工（脚本在测试员之前跑完，不和它抢）
export const ME = VERIFY
  ? {
      name: E.AIQA_VERIFY_USER_1 || "qa1",
      password: E.AIQA_VERIFY_PASSWORD_1 || "",
      url: E.AIQA_VERIFY_URL_1 || E.AIQA_URL,
    }
  : { name: "alice", password: E.AIQA_ALICE_PASSWORD || "", url: E.AIQA_URL }
export const PORTAL = E.AIQA_PORTAL || ""
export const hostOf = (u) => {
  try {
    return new URL(u).host
  } catch {
    return ""
  }
}

// 一个验收点：「看到什么才算过｜没做到时 issue 的标题」。失败时 p0.mjs 按最里面那个没过的验收点出 finding，标题就是竖线后半句
export function point(pass, fail, fn) {
  return test.step(`${pass}｜${fail}`, fn)
}

// 走通的故事截一张终点图（证据），文件名 P0-<故事>-<简述>.png，和测试员的截图放在一起
export async function shot(page, story, what) {
  mkdirSync(SHOTS, { recursive: true })
  const name = `P0-${story}-${what}.png`
  await page.screenshot({ path: join(SHOTS, name) }).catch(() => {})
  test.info().annotations.push({ type: "p0-shot", description: name })
  return name
}

// 脚本动过、没收拾回去的环境（不含密码）：测试员的提示词里列出来，叫它别报
export function envNote(text) {
  test.info().annotations.push({ type: "p0-env", description: text })
}

export function readNote(key) {
  try {
    return JSON.parse(readFileSync(NOTES_FILE, "utf8"))[key] || ""
  } catch {
    return ""
  }
}

export function leaveNote(key, value) {
  if (!NOTES_FILE) return
  let o = {}
  try {
    o = JSON.parse(readFileSync(NOTES_FILE, "utf8"))
  } catch {}
  o[key] = value
  writeFileSync(NOTES_FILE, JSON.stringify(o, null, 1), { mode: 0o600 })
}

// 门户登录。员工第一次进工作区前门户会先出「使用前请知悉」（点了记在账户上，以后不再出）；管理员落在 /admin。
// next：从员工子域名被 nginx 送过来时带的 next=（完整地址，不编码）
// here：已经在门户登录页上（被产品自己送过来的，地址里是产品生成的 next=），就地填，不重新打开
export async function portalLogin(
  page,
  name,
  password,
  { next = "", expectHost = "", here = false } = {}
) {
  if (!here) await page.goto(`${PORTAL}/login${next ? `?next=${next}` : ""}`)
  await page.getByLabel("用户名").fill(name)
  await page.getByLabel("密码", { exact: true }).fill(password)
  await page.getByRole("button", { name: "登录", exact: true }).click()
  if (!expectHost) return
  const ack = page.getByRole("button", { name: /^我知道了/ })
  await expect(async () => {
    if (await ack.isVisible().catch(() => false)) await ack.click()
    expect(hostOf(page.url())).toBe(expectHost)
  }).toPass({ timeout: 45_000, intervals: [500, 1000, 2000] })
}

// 以 ME 登录并等工作区出来（侧栏里有项目）
export async function enterWorkspace(page, { project = "demo" } = {}) {
  if (BARE) {
    await page.goto(
      `${ME.url}/login?token=${encodeURIComponent(E.AIQA_TOKEN || "")}`
    )
    await page.waitForURL(/\/workspace/, { timeout: 30_000 }).catch(() => {})
  } else
    await portalLogin(page, ME.name, ME.password, {
      expectHost: hostOf(ME.url),
    })
  if (!/\/workspace/.test(page.url())) await page.goto(`${ME.url}/workspace`)
  await expect(page.locator("aside").first()).toContainText(project, {
    timeout: 30_000,
  })
}

// 发给工作区（经 nginx，带这个上下文的门户 cookie）的接口请求，返回状态码和正文
// nginx 按连接数限流（cowork_conn），页面刚刷新、一堆请求同时在飞时会回 429：等一下再试，不算产品的问题
export async function api(page, base, name, data = {}) {
  for (let i = 0; ; i++) {
    const headers =
      BARE && E.AIQA_TOKEN ? { authorization: `Bearer ${E.AIQA_TOKEN}` } : {}
    const r = await page.request.post(`${base}/api/${name}`, {
      data,
      headers,
      maxRedirects: 0,
      failOnStatusCode: false,
    })
    if (r.status() !== 429 || i >= 6)
      return { status: r.status(), body: await r.text().catch(() => "") }
    await page.waitForTimeout(1000 * (i + 1))
  }
}

// 记下页面的未捕获异常（pageerror）：每条记一个 p0-pageerror 注解，同一个浏览器上下文后开的页面（第二个标签页、提交窗口）也挂上。
// 返回的数组是这条用例到现在为止的全部异常（{ where: 主机+路径, message: 第一行 }），O8 拿它按页面归类
export function watchPageErrors(page) {
  const errors = []
  const hook = (p) =>
    p.on("pageerror", (err) => {
      let where = p.url()
      try {
        const u = new URL(where)
        where = `${u.host}${u.pathname}`
      } catch {}
      const message = String(err?.message || err)
        .split("\n")[0]
        .slice(0, 300)
      errors.push({ where, message })
      try {
        test.info().annotations.push({
          type: "p0-pageerror",
          description: `${where}：${message}`,
        })
      } catch {}
    })
  hook(page)
  page.context().on("page", hook)
  return errors
}

// 未捕获异常按页面归类成一段话：「页面 A：异常 1；异常 2 ｜ 页面 B：…」
export function pageErrorsByPage(errors) {
  const by = new Map()
  for (const { where, message } of errors) {
    const list = by.get(where) || []
    if (!list.includes(message)) list.push(message)
    by.set(where, list)
  }
  return [...by]
    .map(([where, list]) => `${where}：${list.join("；")}`)
    .join(" ｜ ")
}

// 页面上的文字（找报错、找提示用）
export const bodyText = (page) => page.evaluate(() => document.body.innerText)

// 随机的合格密码（门户的规则：8 位以上、字母加数字、不连续不重复）
export const strongPassword = () =>
  `P0q${Math.random().toString(36).slice(2, 8)}x${Math.floor(Math.random() * 90 + 10)}`
