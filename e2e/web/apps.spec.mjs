// 工作台应用：B14 应用列表拖动排序、撤销和键盘挪动（stories.md 的 B 节）。只用 alice，只在现搭的真 Cowork 上走。
// 用例先用接口读出 alice 的应用列表，在末尾加三个本用例的应用（id 带前缀和时间，地址是本机不用的端口，不填启动命令、手动启动），
// 在「应用」页用鼠标把第三个拖到第一个上面，看提示和撤销；再给一行焦点按 Alt+↓ 挪一格；刷新后看顺序还在。
// 文件名排在 p0-* 前面：结束时（包括失败）把 alice 的应用列表恢复成用例开始时那份（去掉上一次没收拾掉的残留），不改别的设置。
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

// 应用 id 只能是小写字母、数字、短横线；前缀固定，开头按前缀清掉残留
const PREFIX = "p0-b14-"
const NAME_PREFIX = "P0 B14 应用 "
// 一条没过时 Playwright 换新进程重跑：id 带上时间，免得和重跑前那次撞名
const uniq = () => Date.now().toString(36)
const json = (r) => {
  try {
    return JSON.parse(r.body)
  } catch {
    return null
  }
}

// 后端存的应用列表（[{ id, name, url, launch, … }]）；读不到就报错，免得结束时拿空列表把 alice 的列表冲掉
async function appList(page) {
  const r = await api(page, ME.url, "list_workbench_apps")
  const snapshot = json(r)
  if (r.status !== 200 || !Array.isArray(snapshot?.apps))
    throw new Error(`读不到应用列表（${r.status}）：${r.body.slice(0, 200)}`)
  return snapshot.apps
}
async function saveList(page, apps) {
  const r = await api(page, ME.url, "save_workbench_apps", { apps })
  if (r.status !== 200)
    throw new Error(`保存应用列表失败（${r.status}）：${r.body.slice(0, 200)}`)
}
const ownIds = (apps) =>
  apps.map((a) => a.id).filter((id) => id.startsWith(PREFIX))

// 「应用」页右边的列表（桌面布局）和里面的一行
const appsList = (page) => page.locator("[data-apps-list]").first()
const row = (page, id) => appsList(page).locator(`[data-app-item="${id}"]`)
// 界面上本用例那几行的顺序（DOM 顺序就是列表上显示的顺序）
const shownOwnIds = (page) =>
  appsList(page)
    .locator("[data-app-item]")
    .evaluateAll(
      (els, prefix) =>
        els
          .map((el) => el.dataset.appItem)
          .filter((id) => id.startsWith(prefix)),
      PREFIX
    )

// 侧栏导航里的「应用」，等列表里出现本用例的第一行
async function openApps(page, firstId) {
  await page
    .locator("aside")
    .first()
    .getByRole("button", { name: "应用", exact: true })
    .first()
    .click()
  await expect(row(page, firstId)).toBeVisible({ timeout: 30_000 })
}

// 「已移到第 N 位」的提示（sonner 的 toast）
const movedToast = (page) =>
  page.locator("[data-sonner-toast]").filter({ hasText: /已移到第\s*\d+\s*位/ })

test("B14 应用列表拖动排序、撤销和键盘挪动", async ({ page }) => {
  test.skip(
    !COWORK,
    "只在现搭的真 Cowork 上走（会改 alice 的应用列表，结束时恢复）"
  )
  watchPageErrors(page)
  // 用例开始时 alice 的列表（去掉残留以后）；读到了才在结束时恢复
  let original = null
  try {
    await enterWorkspace(page)
    original = (await appList(page)).filter((a) => !a.id.startsWith(PREFIX))
    const stamp = uniq()
    const mine = ["a", "b", "c"].map((k, i) => ({
      id: `${PREFIX}${stamp}-${k}`,
      name: `${NAME_PREFIX}${k.toUpperCase()}`,
      // 本机不用的端口：应用显示「未运行」，不影响排序
      url: `http://127.0.0.1:${59401 + i}/`,
      launch: "manual",
    }))
    const [A, B, C] = mine.map((a) => a.id)
    await saveList(page, [...original, ...mine])
    expect(ownIds(await appList(page)), "加的三个应用没存进去").toEqual([
      A,
      B,
      C,
    ])
    // 刷新一次，页面从头读这份列表
    await page.reload()
    await expect(page.locator("aside").first()).toContainText("demo", {
      timeout: 30_000,
    })
    await openApps(page, A)

    await point(
      "「应用」页列表里依次是本用例加的 A、B、C 三行",
      "应用页列表没显示刚加的应用",
      async () => {
        await expect.poll(() => shownOwnIds(page)).toEqual([A, B, C])
      }
    )

    await point(
      "用鼠标按住 C 拖到 A 上面松手：列表变成 C、A、B，弹出「已移到第 N 位」带「撤销」，服务器上的顺序也变了",
      "应用列表拖动排序不起作用",
      async () => {
        const from = await row(page, C).boundingBox()
        const to = await row(page, A).boundingBox()
        expect(from && to, "找不到要拖的行").toBeTruthy()
        // 按在行的左半边（右边是菜单按钮，在菜单按钮上按下不算拖动）
        const x = from.x + Math.min(40, from.width / 3)
        await page.mouse.move(x, from.y + from.height / 2)
        await page.mouse.down()
        // 分几步移动：先过 4 像素的门槛，再一路拖到 A 的上半部分，让 Motion 判定换位
        await page.mouse.move(x, from.y + from.height / 2 - 8, { steps: 4 })
        await page.mouse.move(x, to.y + to.height / 4, { steps: 20 })
        // 等界面上的顺序变了再松手；松手前不保存、不弹提示
        await expect.poll(() => shownOwnIds(page)).toEqual([C, A, B])
        await expect(movedToast(page)).toHaveCount(0)
        await page.mouse.up()
        const position = original.length + 1
        await expect(movedToast(page).first()).toContainText(
          `已移到第 ${position} 位`,
          { timeout: 15_000 }
        )
        await expect(
          movedToast(page)
            .first()
            .getByRole("button", { name: "撤销", exact: true })
        ).toBeVisible()
        await expect
          .poll(async () => ownIds(await appList(page)), { timeout: 15_000 })
          .toEqual([C, A, B])
        await expect.poll(() => shownOwnIds(page)).toEqual([C, A, B])
      }
    )

    await point(
      "点提示里的「撤销」：列表回到 A、B、C，服务器上的顺序也回去了",
      "应用列表拖动后撤销不起作用",
      async () => {
        await movedToast(page)
          .first()
          .getByRole("button", { name: "撤销", exact: true })
          .click()
        await expect
          .poll(async () => ownIds(await appList(page)), { timeout: 15_000 })
          .toEqual([A, B, C])
        await expect.poll(() => shownOwnIds(page)).toEqual([A, B, C])
      }
    )

    await point(
      "焦点放在 A 这一行上按 Alt+↓：A 下移一格（B、A、C），服务器上的顺序也变了，焦点还在 A 这一行",
      "应用列表用 Option/Alt+方向键挪不动",
      async () => {
        // 等撤销的那条提示消失前就可以按；提示多一条不影响
        const open = row(page, A).locator("[data-app-open]")
        await open.focus()
        await open.press("Alt+ArrowDown")
        await expect.poll(() => shownOwnIds(page)).toEqual([B, A, C])
        await expect
          .poll(async () => ownIds(await appList(page)), { timeout: 15_000 })
          .toEqual([B, A, C])
        await expect(open).toBeFocused()
      }
    )

    await point(
      "刷新页面后再打开「应用」页，顺序还是 B、A、C",
      "应用列表挪动后刷新顺序没保存",
      async () => {
        await page.reload()
        await expect(page.locator("aside").first()).toContainText("demo", {
          timeout: 30_000,
        })
        // 刷新后可能直接停在「应用」页；没看到列表再从侧栏点进去
        if (
          !(await row(page, A)
            .isVisible()
            .catch(() => false))
        )
          await openApps(page, A)
        await expect.poll(() => shownOwnIds(page)).toEqual([B, A, C])
        await shot(page, "B14", "应用列表排序")
      }
    )
  } finally {
    // 不论过没过，把 alice 的列表恢复成开始时那份（没读到就按前缀删掉本用例加的）
    try {
      if (original) await saveList(page, original)
      else {
        const now = await appList(page)
        if (ownIds(now).length)
          await saveList(
            page,
            now.filter((a) => !a.id.startsWith(PREFIX))
          )
      }
    } catch {}
  }
})
