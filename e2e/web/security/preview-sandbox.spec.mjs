// 安全：文档预览地址在浏览器里顶层打开也跑在沙箱里（#2310）。
// 预览代理和工作台同源，平时靠预览框（iframe）的 sandbox 隔离；有人把预览地址直接在新标签页打开时，
// 要靠代理响应头里的 CSP sandbox：页面是不透明源，拿不到工作台的 localStorage、cookie。
// 用例在 alice 的 demo 里建一个最小的 .docx，经接口起预览、在新页面打开预览地址，查响应头和页面里能拿到什么。
// 结束时停掉预览、删掉文件。officecli 没装（或跑不起来）就跳过。
import { execFileSync } from "node:child_process"
import {
  test,
  expect,
  E,
  COWORK,
  ME,
  point,
  shot,
  enterWorkspace,
  api,
} from "../lib.mjs"

const DEMO = E.AIQA_PROJECT_DIR || "/home/cw-alice/work/demo"
// 一条没过时 Playwright 换新进程重跑：名字带上时间，免得和重跑前那次撞名
const uniq = () => Date.now().toString(36).slice(-5)

// 以 alice 的身份在她的家目录里跑命令（runner 有免密 sudo；只在现搭的环境里用）
const asAlice = (...args) =>
  execFileSync(
    "sudo",
    ["-n", "-u", "cw-alice", "env", "HOME=/home/cw-alice", ...args],
    { encoding: "utf8" }
  ).trim()

// 最小的 Word 文档：三个部件就够 officecli 打开
const MAKE_DOCX = `
import sys, zipfile
CT = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>'
RELS = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>'
DOC = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t>S16 sandbox</w:t></w:r></w:p></w:body></w:document>'
with zipfile.ZipFile(sys.argv[1], "w", zipfile.ZIP_DEFLATED) as z:
    z.writestr("[Content_Types].xml", CT)
    z.writestr("_rels/.rels", RELS)
    z.writestr("word/document.xml", DOC)
`

const json = (r) => {
  try {
    return JSON.parse(r.body)
  } catch {
    return null
  }
}

test("S16 预览地址顶层打开也跑在沙箱里", async ({ page, context }) => {
  test.skip(
    !COWORK,
    "只在现搭的真 Cowork 上走（要往 demo 里写一个 .docx，用完删掉）"
  )
  await enterWorkspace(page)
  const office = json(await api(page, ME.url, "officecli_detect"))
  test.skip(
    !office?.installed || Boolean(office?.runtimeError),
    "这台 Cowork 上没装 officecli（或跑不起来），起不了文档预览"
  )

  const NAME = `e2e-s16-${uniq()}.docx`
  asAlice("python3", "-c", MAKE_DOCX, `${DEMO}/${NAME}`)
  let started = null
  const preview = await context.newPage()
  try {
    // 工作台自己的 localStorage 里有东西（登录、界面设置），后面拿它和预览页比
    const workbenchKeys = await page.evaluate(() => Object.keys(localStorage))

    const r = await api(page, ME.url, "start_office_watch", {
      rootPath: DEMO,
      path: NAME,
    })
    started = json(r)
    expect(started?.port, `起不了文档预览：${r.status} ${r.body}`).toBeTruthy()
    const url = `${ME.url}/api/office-watch-proxy/${started.port}/?cap=${encodeURIComponent(started.cap)}`

    await point(
      "新标签页直接打开预览地址，响应头带 CSP sandbox（没有 allow-same-origin）和 nosniff",
      "预览地址的响应没有带沙箱响应头",
      async () => {
        const resp = await preview.goto(url, { waitUntil: "domcontentloaded" })
        expect(resp?.status()).toBe(200)
        const h = resp.headers()
        const csp = h["content-security-policy"] || ""
        expect(csp).toMatch(/(^|;)\s*sandbox\b/)
        expect(csp).not.toMatch(/allow-same-origin/)
        expect(h["x-content-type-options"]).toBe("nosniff")
      }
    )
    await point(
      "预览页里是不透明源：document.domain、localStorage 访问报错或是空的，拿不到工作台的数据和 cookie",
      "顶层打开的预览页能读到工作台的 localStorage 或 cookie",
      async () => {
        const seen = await preview.evaluate(() => {
          const out = { origin: String(window.origin) }
          try {
            out.domain = document.domain
          } catch (e) {
            out.domainError = String(e && e.name)
          }
          try {
            out.keys = Object.keys(window.localStorage)
          } catch (e) {
            out.storageError = String(e && e.name)
          }
          try {
            out.cookie = document.cookie
          } catch (e) {
            out.cookieError = String(e && e.name)
          }
          return out
        })
        expect(seen.origin).toBe("null")
        // localStorage 要么直接报错，要么是空的，绝不能是工作台那一份
        if (!seen.storageError) {
          expect(seen.keys ?? []).toHaveLength(0)
          if (workbenchKeys.length)
            expect(seen.keys ?? []).not.toEqual(workbenchKeys)
        }
        expect(seen.cookie || "").toBe("")
        await shot(preview, "S16", "preview-sandboxed")
      }
    )
  } finally {
    await preview.close().catch(() => {})
    if (started?.cap)
      await api(page, ME.url, "stop_office_watch", {
        rootPath: DEMO,
        path: NAME,
        cap: started.cap,
        hold: started.hold,
      }).catch(() => {})
    try {
      asAlice("rm", "-f", `${DEMO}/${NAME}`)
    } catch {
      // 删不掉就留着，名字带时间，不影响下一轮
    }
  }
})
