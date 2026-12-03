// P0 固定脚本：登录、门户、管理员（stories.md 的 A1 A2 Q1 Q2 Q3 Q5 Q6）。每条测试一个新的浏览器上下文（没有登录状态）。
// 验收点照 stories.md 那一条的「预期」写；A1 按 Cowork 环境改写过（#79：nginx 先把没登录的请求送去门户，是有意的）。
import {
  test,
  expect,
  E,
  COWORK,
  VERIFY,
  ME,
  PORTAL,
  hostOf,
  point,
  shot,
  portalLogin,
  enterWorkspace,
  api,
  leaveNote,
  readNote,
  envNote,
  strongPassword,
} from "./lib.mjs"

const DOMAIN = E.AIQA_DOMAIN || ""
const sub = (u) => `https://${u}.${DOMAIN}`
const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")

test(
  "A1 没登录打开工作区被送去门户登录",
  { tag: "@smoke-readonly" },
  async ({ page }) => {
    test.skip(!COWORK && !VERIFY, "只在真 Cowork 和验收机上走")
    await point(
      "没登录打开工作区的 /login?token=… 被送到门户登录页",
      "没登录打开工作区的 token 链接没被送去门户",
      async () => {
        await page.goto(`${ME.url}/login?token=p0-not-a-token`)
        await expect(page).toHaveURL(new RegExp(`^${esc(PORTAL)}/login`), {
          timeout: 20_000,
        })
      }
    )
    await point(
      "门户登录页只有用户名和密码，没有 token 输入框",
      "门户登录页出现了 token 输入框",
      async () => {
        await expect(page.getByLabel("用户名")).toBeVisible()
        await expect(page.getByLabel("密码", { exact: true })).toBeVisible()
        await expect(
          page.locator(
            'input[name="token"], input[placeholder*="token" i], input[placeholder*="令牌"]'
          )
        ).toHaveCount(0)
      }
    )
    await point(
      "没登录打开 /workspace 被送到门户，登录后回到这个工作区",
      "从门户登录后没回到原来的工作区",
      async () => {
        await page.goto(`${ME.url}/workspace`)
        await expect(page).toHaveURL(
          new RegExp(`^${esc(PORTAL)}/login\\?next=`),
          { timeout: 20_000 }
        )
        // 就在产品送过来的这一页上登录：验的是门户自己生成的 next=，不是我们拼的
        await portalLogin(page, ME.name, ME.password, {
          here: true,
          expectHost: hostOf(ME.url),
        })
        await expect(page).toHaveURL(/\/workspace/, { timeout: 20_000 })
        await expect(page.locator("aside").first()).toBeVisible({
          timeout: 30_000,
        })
      }
    )
    await shot(page, "A1", "workspace")
  }
)

test(
  "A2 已登录时打开带错误 token 的链接",
  { tag: "@smoke-readonly" },
  async ({ page }) => {
    test.skip(!COWORK && !VERIFY, "只在真 Cowork 和验收机上走")
    await enterWorkspace(page)
    // 门户模式下工作区进来后才写一个占位令牌（cowork-sso），刚进来时可能还是空的（run 130 验收机上就是）：等它写好再记
    const readToken = () =>
      page.evaluate(() => localStorage.getItem("codeg_token")).catch(() => null)
    await expect
      .poll(readToken, { timeout: 10_000 })
      .not.toBeNull()
      .catch(() => {})
    const before = await readToken()
    for (const [what, tk] of [
      ["随便写的", "p0-wrong-token"],
      ["带脚本的", "<script>alert(1)</script>&x=1"],
      ["3000 个字符的", "x".repeat(3000)],
    ]) {
      await point(
        `打开${what} token 链接：回到工作区、提示「链接里的令牌没有使用」`,
        "已登录时打开带错误 token 的链接没有明确提示",
        async () => {
          await page.goto(`${ME.url}/login?token=${encodeURIComponent(tk)}`)
          await expect(
            page.getByText("已经登录，链接里的令牌没有使用").first()
          ).toBeVisible({ timeout: 15_000 })
          await expect(page).toHaveURL(/\/workspace/, { timeout: 15_000 })
        }
      )
      await point(
        `打开${what} token 链接后本地的登录令牌没被改掉`,
        "已登录时打开 token 链接悄悄改写了本地令牌",
        async () => {
          const now = await readToken()
          expect(now).not.toBe(tk)
          if (before) expect(now).toBe(before)
        }
      )
    }
    await shot(page, "A2", "token-ignored")
  }
)

test("Q1 员工经门户进自己的工作区", async ({ page }) => {
  test.skip(!COWORK, "只在现搭的真 Cowork 上走")
  await point(
    "门户用户名密码登录，一步进到 alice 的子域名",
    "门户登录后没进到自己的工作区",
    async () => {
      await portalLogin(page, "alice", E.AIQA_ALICE_PASSWORD, {
        expectHost: hostOf(E.AIQA_URL),
      })
      await expect(page.locator("aside").first()).toContainText("demo", {
        timeout: 30_000,
      })
    }
  )
  await point(
    "工作区里看不到 token 表单和密码框",
    "门户登录进工作区后出现了 token 表单",
    async () => {
      await expect(page.locator('input[type="password"]')).toHaveCount(0)
      await expect(
        page.locator(
          'input[name="token"], input[placeholder*="token" i], input[placeholder*="令牌"]'
        )
      ).toHaveCount(0)
    }
  )
  await point(
    "刷新以后还在 alice 的工作区，不用重登",
    "刷新工作区后被要求重新登录",
    async () => {
      await page.reload()
      await expect(page.locator("aside").first()).toContainText("demo", {
        timeout: 30_000,
      })
      expect(hostOf(page.url())).toBe(hostOf(E.AIQA_URL))
    }
  )
  await point(
    "新开一个标签打开工作区，不用重登",
    "新开标签打开工作区被要求重新登录",
    async () => {
      const p2 = await page.context().newPage()
      await p2.goto(`${E.AIQA_URL}/workspace`)
      await expect(p2.locator("aside").first()).toContainText("demo", {
        timeout: 30_000,
      })
      expect(hostOf(p2.url())).toBe(hostOf(E.AIQA_URL))
      await p2.close()
    }
  )
  await shot(page, "Q1", "workspace")
})

test("Q2 新员工首次登录要先改密码", async ({ page }) => {
  test.skip(!COWORK, "只在现搭的真 Cowork 上走")
  const initial = E.AIQA_BOB_INITIAL_PASSWORD
  const old = page.getByLabel("初始密码")
  const fresh = page.getByLabel("新密码", { exact: true })
  const again = page.getByLabel("再输一次新密码")
  const submit = async (a, b, c) => {
    await old.fill(a)
    await fresh.fill(b)
    await again.fill(c)
    await page.getByRole("button", { name: "修改密码" }).click()
  }
  const toBobWorkspace = async () => {
    const ack = page.getByRole("button", { name: /^我知道了/ })
    await expect(async () => {
      if (await ack.isVisible().catch(() => false)) await ack.click()
      expect(hostOf(page.url())).toBe(`bob.${DOMAIN}`)
    }).toPass({ timeout: 45_000, intervals: [500, 1000, 2000] })
    await expect(page.locator("aside").first()).toBeVisible({ timeout: 30_000 })
  }
  const entry = () =>
    point(
      "空工作区里有第一步做什么的入口（新建或打开项目）",
      "新员工的空工作区没有引导下一步",
      async () => {
        await expect(
          page
            .getByRole("button", {
              name: /新建或打开项目|打开文件夹|新建项目|Open folder|New project/,
            })
            .first()
        ).toBeVisible({ timeout: 20_000 })
      }
    )
  // 重跑：上一次已经把密码改掉了（初始密码不能再用，也别拿它去撞门户的失败次数限制），只验改好的密码能进、空工作区的入口
  const changed = test.info().retry ? readNote("bobPassword") : ""
  if (changed) {
    await point(
      "合格的新密码改成功，看过「使用前请知悉」直接进 bob 的工作区",
      "新员工改完密码没有进到自己的工作区",
      async () => {
        await portalLogin(page, "bob", changed)
        await toBobWorkspace()
      }
    )
    await entry()
    await shot(page, "Q2", "bob-workspace")
    return
  }
  await point(
    "bob 用初始密码登录后被带到「修改初始密码」",
    "新员工用初始密码登录没被要求先改密码",
    async () => {
      await portalLogin(page, "bob", initial)
      await expect(page).toHaveURL(/\/password/, { timeout: 15_000 })
      await expect(page.getByText("修改初始密码")).toBeVisible()
    }
  )
  // 一次只提交一组，看完结果再试下一组（stories.md Q2）
  await point(
    "弱密码 12345678 被拒，有中文说明，还停在改密码页",
    "改初始密码时弱密码被接受或没有说明",
    async () => {
      await submit(initial, "12345678", "12345678")
      await expect(page.locator(".notice.error")).toContainText("新密码", {
        timeout: 10_000,
      })
      await expect(page).toHaveURL(/\/password/)
    }
  )
  await point(
    "两次输入不一致被拒，提示「两次输入的新密码不一样」",
    "改初始密码时两次不一致没有明确提示",
    async () => {
      await submit(initial, "P0mismatch71a", "P0mismatch71b")
      await expect(page.locator(".notice.error")).toContainText(
        "两次输入的新密码不一样",
        { timeout: 10_000 }
      )
      await expect(page).toHaveURL(/\/password/)
    }
  )
  await point(
    "新密码和初始密码相同被拒，有说明",
    "改初始密码时新旧相同被接受或没有说明",
    async () => {
      await submit(initial, initial, initial)
      await expect(page.locator(".notice.error")).toContainText(
        /不能和(原|初始)密码一样/,
        { timeout: 10_000 }
      )
      await expect(page).toHaveURL(/\/password/)
    }
  )
  const pw = strongPassword()
  await point(
    "合格的新密码改成功，看过「使用前请知悉」直接进 bob 的工作区",
    "新员工改完密码没有进到自己的工作区",
    async () => {
      await submit(initial, pw, pw)
      // 改成功了就记下：后面的测试员要用 bob 时用它（s_p0 写进测试员的提示词）
      leaveNote("bobPassword", pw)
      envNote(
        "bob 的首次登录（改初始密码、看「使用前请知悉」）已经走过，初始密码不能再用"
      )
      await toBobWorkspace()
    }
  )
  await entry()
  await shot(page, "Q2", "bob-workspace")
})

test("Q3 登出与会话过期", async ({ page }) => {
  test.skip(!COWORK, "只在现搭的真 Cowork 上走")
  await enterWorkspace(page)
  await point(
    "账户菜单「退出」回到门户登录页",
    "从账户菜单退出后没回到门户登录页",
    async () => {
      await page.getByRole("button", { name: /账户/ }).first().click()
      await page.getByRole("menuitem", { name: /^退出/ }).first().click()
      await expect(page).toHaveURL(new RegExp(`^${esc(PORTAL)}/login`), {
        timeout: 20_000,
      })
    }
  )
  await point(
    "退出后再打开 alice 的工作区被带去门户登录，不是报错或 token 表单",
    "退出后打开工作区没有被带去门户登录",
    async () => {
      await page.goto(`${E.AIQA_URL}/workspace`)
      await expect(page).toHaveURL(new RegExp(`^${esc(PORTAL)}/login`), {
        timeout: 20_000,
      })
      await expect(page.getByLabel("用户名")).toBeVisible()
    }
  )
  await point(
    "退出后工作区的接口不再认这个浏览器",
    "退出后工作区接口仍然能用",
    async () => {
      const r = await api(page, E.AIQA_URL, "list_open_folder_details")
      expect(r.status).not.toBe(200)
    }
  )
  await shot(page, "Q3", "logged-out")
})

test("Q5 已停用的员工登录被拒", async ({ page }) => {
  test.skip(!COWORK, "只在现搭的真 Cowork 上走")
  await point(
    "carol 用正确密码登录被拒，说明「账户已停用，请联系管理员」",
    "已停用的员工登录没有被拒或没有说明",
    async () => {
      await portalLogin(page, "carol", E.AIQA_CAROL_PASSWORD)
      await expect(page.getByText("这个账户已停用，请联系管理员")).toBeVisible({
        timeout: 15_000,
      })
      expect(hostOf(page.url())).toBe(hostOf(PORTAL))
    }
  )
  await point(
    "打开 carol 的子域名被送回门户，进不到任何工作区",
    "已停用员工的子域名还能打开工作区",
    async () => {
      await page.goto(`${sub("carol")}/workspace`)
      await expect(async () =>
        expect(hostOf(page.url())).toBe(hostOf(PORTAL))
      ).toPass({ timeout: 20_000 })
      await expect(page.locator("aside")).toHaveCount(0)
    }
  )
  await shot(page, "Q5", "carol-refused")
})

test("Q6 管理员开通员工", async ({ page }) => {
  test.skip(!COWORK, "只在现搭的真 Cowork 上走")
  test.setTimeout(300_000)
  // 不用 dave：测试员的 Q7 要自己开 dave；这里开一个一次性的，测完删掉
  const NAME = "pzdave"
  const name = page.getByLabel(/名字（小写/)
  const label = page.getByLabel("显示名")
  const create = page.getByRole("button", { name: "开通", exact: true })
  let posts = 0
  page.on("request", (r) => {
    if (
      r.method() === "POST" &&
      /\/api\/users$/.test(new URL(r.url()).pathname)
    )
      posts++
  })
  await point(
    "admin 登录门户进管理端的员工页",
    "管理员登录后进不了员工页",
    async () => {
      await portalLogin(page, "admin", E.AIQA_ADMIN_PASSWORD)
      await expect(page).toHaveURL(/\/admin/, { timeout: 20_000 })
      await page.goto(`${PORTAL}/admin/users`)
      await expect(name).toBeVisible({ timeout: 20_000 })
    }
  )
  for (const bad of ["Dave", "da ve"]) {
    await point(
      `非法名字「${bad}」当场提示「小写字母开头…」，不发请求`,
      "开通员工时非法名字没有中文提示",
      async () => {
        await name.fill(bad)
        await label.fill("P0 测试")
        const before = posts
        await create.click()
        expect(await name.evaluate((e) => e.validationMessage)).toContain(
          "小写字母开头"
        )
        expect(posts).toBe(before)
      }
    )
  }
  for (const [what, taken] of [
    ["保留名", "admin"],
    ["重名", "alice"],
  ]) {
    await point(
      `${what}「${taken}」被拒并有说明，不出初始密码`,
      `开通员工时${what}没有被拒或没有说明`,
      async () => {
        // 上一次的提示条先关掉，看到的才是这一次的
        if (await page.locator(".notice .close").count())
          await page.locator(".notice .close").first().click()
        await expect(page.locator(".notice.error")).toHaveCount(0)
        await name.fill(taken)
        await label.fill("P0 测试")
        await create.click()
        await expect(page.locator(".notice.error")).toBeVisible({
          timeout: 30_000,
        })
        await expect(page.getByText(/只显示这一次/)).toHaveCount(0)
      }
    )
  }
  await point(
    `开通 ${NAME}：看到初始密码和「只显示这一次」`,
    "开通员工后没看到初始密码和只显示一次的提醒",
    async () => {
      await name.fill(NAME)
      await label.fill("P0 一次性")
      await create.click()
      await expect(page.getByText(/只显示这一次/)).toBeVisible({
        timeout: 180_000,
      })
      await expect(page.locator(".notice.success")).toContainText("初始密码")
    }
  )
  await point(
    `员工列表里有 ${NAME}，状态「待首次登录」`,
    "新开通的员工在列表里不是待首次登录",
    async () => {
      await expect(
        page.getByRole("row").filter({ hasText: NAME }).first()
      ).toContainText("待首次登录", { timeout: 20_000 })
    }
  )
  await shot(page, "Q6", "created")
  // 收拾：删掉这个一次性员工（界面上要过两道 prompt，直接调同一个接口）
  const del = await page.evaluate(async (n) => {
    const r = await fetch(`/api/users/${n}`, {
      method: "DELETE",
      headers: { "content-type": "application/json" },
      body: "{}",
      credentials: "same-origin",
    })
    return r.status
  }, NAME)
  if (del !== 200)
    envNote(`门户里多了一个一次性员工 ${NAME}（Q6 开的，删除时 HTTP ${del}）`)
})
