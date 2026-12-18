// 文件树和预览：B4 文件树浏览与预览、K2 PDF 并排（stories.md 的 B 节、K 节）。
// 文件名排在 p0-* 前面：图片、PDF 是用例自己在 demo 根目录写的，结束时删掉；开过的文件标签也关掉（H1 看 demo 的改动、G1 看终端面板，不能被它们影响）。
// 不改 alice 的设置。只在现搭的真 Cowork 上走（要往 demo 里写文件）。
import { execFileSync } from "node:child_process"
import {
  test,
  expect,
  E,
  COWORK,
  point,
  shot,
  enterWorkspace,
  watchPageErrors,
} from "./lib.mjs"

const DEMO = E.AIQA_PROJECT_DIR || "/home/cw-alice/work/demo"
// 一条没过时 Playwright 换新进程重跑：文件名带上种子和时间，免得和重跑前那次撞名
const SEED = process.env.P0_SEED || "local"
const uniq = () => `${SEED}-${Date.now().toString(36)}`.replace(/[^\w-]/g, "")

// 以 alice 的身份写、删 demo 里的文件（runner 有免密 sudo；只在现搭的环境里用）
const asAlice = (args, opts = {}) =>
  execFileSync(
    "sudo",
    ["-n", "-u", "cw-alice", "env", "HOME=/home/cw-alice", ...args],
    { encoding: "utf8", ...opts }
  )
const writeAsAlice = (path, data) =>
  asAlice(["sh", "-c", 'cat > "$1"', "sh", path], { input: data })
const removeAsAlice = (path) => {
  try {
    asAlice(["rm", "-f", path])
  } catch {}
}

// 1×1 的 PNG（合法的 IHDR / IDAT / IEND）
const PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg==",
  "base64"
)

// 两页的 PDF，每页一行字（「P0 K2 page 1」「P0 K2 page 2」），交叉引用表按实际偏移写
function twoPagePdf() {
  const page = (contents) =>
    `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 7 0 R >> >> /Contents ${contents} 0 R >>`
  const stream = (text) => {
    const s = `BT /F1 36 Tf 72 700 Td (${text}) Tj ET`
    return `<< /Length ${s.length} >>\nstream\n${s}\nendstream`
  }
  const objs = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R 4 0 R] /Count 2 >>",
    page(5),
    page(6),
    stream("P0 K2 page 1"),
    stream("P0 K2 page 2"),
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
  ]
  let out = "%PDF-1.4\n"
  const offsets = objs.map((body, i) => {
    const at = out.length
    out += `${i + 1} 0 obj\n${body}\nendobj\n`
    return at
  })
  const xref = out.length
  out += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n`
  out += offsets
    .map((o) => `${String(o).padStart(10, "0")} 00000 n \n`)
    .join("")
  out += `trailer\n<< /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`
  return Buffer.from(out, "latin1")
}

// 文件栏（打开的文件显示在这里）和会话栏
const filesPane = (page) =>
  page.locator('[data-workspace-pane="files"]').first()
const conversationPane = (page) =>
  page.locator('[data-workspace-pane="conversation"]').first()

// 终端、辅助面板跟着「当前文件夹」走：刚登录时一个标签页都没开，先在侧栏 demo 上右键「新建会话」开一个 demo 里的空会话标签页（不发消息就不落库）
async function openProject(page, name = "demo") {
  await page
    .locator("aside")
    .first()
    .getByText(name, { exact: true })
    .first()
    .click({ button: "right" })
  await page.getByRole("menuitem", { name: "新建会话" }).first().click()
}

// 辅助面板（右侧）切到某个页签：面板收着先打开；已经选中的页签别再点（会整个收起）
async function auxTab(page, name) {
  const aux = page.getByRole("complementary", { name: "辅助面板" })
  if (!(await aux.getByRole("tab", { name }).count()))
    await page.getByRole("button", { name: "切换辅助面板" }).first().click()
  const tab = aux.getByRole("tab", { name })
  await expect(tab).toBeVisible({ timeout: 15_000 })
  if ((await tab.getAttribute("aria-selected")) !== "true") await tab.click()
  return aux
}

// 窄窗口（1280 宽、侧栏和辅助面板都开着）打开文件标签后，对话列不到 420px，
// 让位规则（#3104）会自动收起辅助面板。等它滑完（240ms 加收尾）再看：收起了就点「切换辅助面板」
// 打开（用户自己打开过，这次进入文件标签不会再自动收），再接着点树里的下一个文件（#3141）
async function ensureAuxOpen(page, aux) {
  await page.waitForTimeout(600)
  const filesTab = aux.getByRole("tab", { name: "文件" }).first()
  if (await filesTab.isVisible().catch(() => false)) return
  await page.getByRole("button", { name: "切换辅助面板" }).first().click()
  await expect(filesTab).toBeVisible({ timeout: 15_000 })
  if ((await filesTab.getAttribute("aria-selected")) !== "true")
    await filesTab.click()
}

// 文件树里点一个文件，文件栏的标签条里出现它、成为当前标签
async function openFromTree(page, aux, name) {
  await ensureAuxOpen(page, aux)
  await aux.getByRole("treeitem", { name, exact: true }).first().click()
  await expect(
    page.getByRole("tab", { selected: true }).filter({ hasText: name }).first()
  ).toBeVisible({ timeout: 20_000 })
}

// 关掉用例自己开的文件标签（右键「关闭」），文件栏回到开之前的样子；关不掉不算用例没过
async function closeFileTabs(page, names) {
  for (const name of names) {
    const tab = page.getByRole("tab").filter({ hasText: name }).first()
    if (!(await tab.isVisible().catch(() => false))) continue
    await tab.click({ button: "right" }).catch(() => {})
    await page
      .getByRole("menuitem", { name: "关闭", exact: true })
      .first()
      .click({ timeout: 5_000 })
      .catch(() => page.keyboard.press("Escape"))
  }
}

// Monaco 把一行代码拆成带 mtkN 类的小段，不同的 N 是不同的颜色：有两种以上才算高亮了
const tokenColors = (page) =>
  filesPane(page)
    .locator(".monaco-editor .view-lines")
    .first()
    .evaluate(
      (el) =>
        [
          ...new Set(
            [...el.querySelectorAll("span[class*='mtk']")]
              .map((s) => [...s.classList].find((c) => /^mtk\d+$/.test(c)))
              .filter(Boolean)
          ),
        ].length
    )
    .catch(() => 0)

test("B4 文件树浏览与预览", async ({ page }) => {
  test.skip(
    !COWORK,
    "只在现搭的真 Cowork 上走（要往 demo 里写一张图片，用完删掉）"
  )
  watchPageErrors(page)
  // demo 里有代码（src/app.ts）和 Markdown（README.md），没有图片：先写一张
  const image = `p0-b4-${uniq()}.png`
  writeAsAlice(`${DEMO}/${image}`, PNG)
  try {
    await enterWorkspace(page)
    await openProject(page)
    const aux = await auxTab(page, "文件")
    await point(
      "文件树里展开 src 目录，看得到里面的 app.ts",
      "文件树里展开目录看不到里面的文件",
      async () => {
        await expect(
          aux.getByRole("treeitem", { name: "src", exact: true }).first()
        ).toBeVisible({ timeout: 20_000 })
        await aux
          .getByRole("treeitem", { name: "src", exact: true })
          .first()
          .click()
        await expect(
          aux.getByRole("treeitem", { name: "app.ts", exact: true }).first()
        ).toBeVisible({ timeout: 15_000 })
      }
    )
    await point(
      "点 app.ts，文件栏里是它的代码，带语法高亮",
      "点代码文件后预览没有代码或没有语法高亮",
      async () => {
        await openFromTree(page, aux, "app.ts")
        await expect
          .poll(
            () =>
              filesPane(page)
                .locator(".monaco-editor .view-lines")
                .first()
                .innerText()
                .then((t) => t.replace(/ /g, " "))
                .catch(() => ""),
            { timeout: 20_000 }
          )
          .toContain("export function greet")
        await expect
          .poll(() => tokenColors(page), { timeout: 20_000 })
          .toBeGreaterThan(1)
      }
    )
    await point(
      "点 README.md，看到渲染出来的标题 demo",
      "Markdown 文件的预览没有渲染出标题",
      async () => {
        await openFromTree(page, aux, "README.md")
        // Markdown 点开直接是渲染视图，只有切到「编辑源码」以后才有「预览」按钮（12-03 那轮等这个按钮超时）；
        // 万一记住了上次的源码模式，才点「预览」切回来
        const heading = filesPane(page)
          .getByRole("heading", { name: "demo", exact: true })
          .first()
        const preview = filesPane(page).getByRole("button", {
          name: "预览",
          exact: true,
        })
        await expect(heading.or(preview).first()).toBeVisible({
          timeout: 20_000,
        })
        if (!(await heading.isVisible())) await preview.click()
        await expect(heading).toBeVisible({ timeout: 20_000 })
        // 渲染出来的是标题，不是带 # 的源码
        await expect(
          filesPane(page).getByText("# demo", { exact: true })
        ).toHaveCount(0)
      }
    )
    await point(
      `点 ${image}，文件栏里显示这张图片，图片加载成功`,
      "点图片文件后看不到图片",
      async () => {
        await expect(
          aux.getByRole("treeitem", { name: image, exact: true }).first()
        ).toBeVisible({ timeout: 20_000 })
        await openFromTree(page, aux, image)
        const img = filesPane(page).locator(`img[alt="${image}"]`).first()
        await expect(img).toBeVisible({ timeout: 20_000 })
        await expect
          .poll(
            () =>
              img
                .evaluate((el) => el.complete && el.naturalWidth > 0)
                .catch(() => false),
            { timeout: 15_000 }
          )
          .toBe(true)
      }
    )
    await shot(page, "B4", "preview")
  } finally {
    await closeFileTabs(page, ["app.ts", "README.md", image]).catch(() => {})
    removeAsAlice(`${DEMO}/${image}`)
  }
})

test("K2 PDF 并排", async ({ page }) => {
  test.skip(
    !COWORK,
    "只在现搭的真 Cowork 上走（要往 demo 里写一个 PDF，用完删掉）"
  )
  watchPageErrors(page)
  const pdf = `p0-k2-${uniq()}.pdf`
  writeAsAlice(`${DEMO}/${pdf}`, twoPagePdf())
  const pageNo = () => filesPane(page).getByRole("textbox", { name: "页码" })
  const firstPageWidth = () =>
    filesPane(page)
      .locator('.pdfViewer .page[data-page-number="1"]')
      .first()
      .boundingBox()
      .then((b) => Math.round(b?.width || 0))
      .catch(() => 0)
  try {
    await enterWorkspace(page)
    await openProject(page)
    const aux = await auxTab(page, "文件")
    await point(
      `点 ${pdf}，文件栏里打开 PDF，一共 2 页`,
      "PDF 打不开或页数不对",
      async () => {
        await expect(
          aux.getByRole("treeitem", { name: pdf, exact: true }).first()
        ).toBeVisible({ timeout: 20_000 })
        await openFromTree(page, aux, pdf)
        await expect(
          filesPane(page).getByRole("region", { name: "PDF 文档" })
        ).toBeVisible({ timeout: 20_000 })
        await expect(pageNo()).toBeEnabled({ timeout: 30_000 })
        await expect(
          filesPane(page).getByText("/ 2", { exact: true })
        ).toBeVisible()
        await expect(
          filesPane(page).locator('.pdfViewer .page[data-page-number="2"]')
        ).toBeAttached()
      }
    )
    await point(
      "页码框填 2 回车，翻到第 2 页",
      "PDF 翻不到第 2 页",
      async () => {
        await pageNo().fill("2")
        await pageNo().press("Enter")
        await expect(pageNo()).toHaveValue("2", { timeout: 10_000 })
        // 第 2 页滚进了视野（PDF.js 只渲染看得见的页，渲染了才有那一页的字）
        await expect(
          filesPane(page).locator('.pdfViewer .page[data-page-number="2"]')
        ).toContainText("page 2", { timeout: 15_000 })
      }
    )
    await point(
      "点「放大」页面变宽，点「缩小」页面变窄",
      "PDF 放大缩小后页面大小没变",
      async () => {
        const before = await firstPageWidth()
        expect(before, "第 1 页的宽度").toBeGreaterThan(0)
        await filesPane(page)
          .getByRole("button", { name: "放大", exact: true })
          .click()
        await expect
          .poll(firstPageWidth, { timeout: 10_000 })
          .toBeGreaterThan(before)
        const zoomed = await firstPageWidth()
        await filesPane(page)
          .getByRole("button", { name: "缩小", exact: true })
          .click()
        await filesPane(page)
          .getByRole("button", { name: "缩小", exact: true })
          .click()
        await expect
          .poll(firstPageWidth, { timeout: 10_000 })
          .toBeLessThan(zoomed)
      }
    )
    await point(
      "PDF 和会话并排显示：两栏都看得见、左右不重叠",
      "打开 PDF 后会话栏被挡住，不能并排",
      async () => {
        const conv = await conversationPane(page).boundingBox()
        const files = await filesPane(page).boundingBox()
        expect(
          conv && conv.width > 100,
          `会话栏的大小：${JSON.stringify(conv)}`
        ).toBeTruthy()
        expect(
          files && files.width > 100,
          `文件栏的大小：${JSON.stringify(files)}`
        ).toBeTruthy()
        await expect(conversationPane(page)).toBeVisible()
        await expect(filesPane(page)).toBeVisible()
        const apart =
          conv.x + conv.width <= files.x + 1 ||
          files.x + files.width <= conv.x + 1
        expect(
          apart,
          `会话栏 ${JSON.stringify(conv)} 和文件栏 ${JSON.stringify(files)} 重叠了`
        ).toBe(true)
      }
    )
    await shot(page, "K2", "pdf")
  } finally {
    await closeFileTabs(page, [pdf]).catch(() => {})
    removeAsAlice(`${DEMO}/${pdf}`)
  }
})
