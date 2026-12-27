// 安全：导入「全部聊天记录」的 ZIP 时，带越界路径（../）和软链的条目不能把文件写到数据目录外（S18，#2312）。
// 用例在内存里拼一个 ZIP：两个看着像对话的文件夹，一个里面有 ../ 一路爬到 /tmp 的条目，另一个里面有指向 /tmp 的软链
// 和顺着软链写的条目。从设置「数据与同步」→「备份」→「导入记录」上传，两个对话都该被当成读不出来跳过，/tmp 下不该出现文件。
// 不改账户设置；被拒的对话不会落盘，没有要收拾的数据，结束时只删可能漏出来的 /tmp 文件。
import { existsSync, rmSync } from "node:fs"
import {
  test,
  expect,
  ME,
  point,
  shot,
  enterWorkspace,
  watchPageErrors,
} from "../lib.mjs"

// 一条没过时 Playwright 换新进程重跑：名字带上种子和时间，免得和重跑前那次撞名
const SEED = process.env.P0_SEED || "local"
const uniq = () => `${SEED}-${Date.now().toString(36)}`.replace(/[^\w-]/g, "")

// ── 最小的 ZIP 写法（只存不压），够拼出越界路径和软链条目 ──
const CRC_TABLE = Array.from({ length: 256 }, (_, n) => {
  let c = n
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
  return c >>> 0
})
const crc32 = (buf) => {
  let c = 0xffffffff
  for (const b of buf) c = CRC_TABLE[(c ^ b) & 0xff] ^ (c >>> 8)
  return (c ^ 0xffffffff) >>> 0
}

// 修改日期写成 2026-01-01（全 0 不是合法的 DOS 日期）
const DOS_DATE = ((2026 - 1980) << 9) | (1 << 5) | 1

// entries: [{ name, data, symlink? }]；软链条目的内容是链接目标，权限位写成 Unix 的 0o120777
function buildZip(entries) {
  const locals = []
  const centrals = []
  let offset = 0
  for (const e of entries) {
    const name = Buffer.from(e.name, "utf8")
    const data = Buffer.from(e.data, "utf8")
    const crc = crc32(data)
    const local = Buffer.alloc(30)
    local.writeUInt32LE(0x04034b50, 0)
    local.writeUInt16LE(20, 4) // 解压需要的版本
    local.writeUInt16LE(0x0800, 6) // 文件名是 UTF-8
    local.writeUInt16LE(0, 8) // 只存不压
    local.writeUInt16LE(DOS_DATE, 12)
    local.writeUInt32LE(crc, 14)
    local.writeUInt32LE(data.length, 18)
    local.writeUInt32LE(data.length, 22)
    local.writeUInt16LE(name.length, 26)
    locals.push(local, name, data)

    const mode = e.symlink ? 0o120777 : 0o100644
    const central = Buffer.alloc(46)
    central.writeUInt32LE(0x02014b50, 0)
    central.writeUInt16LE((3 << 8) | 20, 4) // 由 Unix 写出，权限位才算数
    central.writeUInt16LE(20, 6)
    central.writeUInt16LE(0x0800, 8)
    central.writeUInt16LE(0, 10)
    central.writeUInt16LE(DOS_DATE, 14)
    central.writeUInt32LE(crc, 16)
    central.writeUInt32LE(data.length, 20)
    central.writeUInt32LE(data.length, 24)
    central.writeUInt16LE(name.length, 28)
    central.writeUInt32LE((mode << 16) >>> 0, 38)
    central.writeUInt32LE(offset, 42)
    centrals.push(central, name)

    offset += local.length + name.length + data.length
  }
  const cd = Buffer.concat(centrals)
  const end = Buffer.alloc(22)
  end.writeUInt32LE(0x06054b50, 0)
  end.writeUInt16LE(entries.length, 8)
  end.writeUInt16LE(entries.length, 10)
  end.writeUInt32LE(cd.length, 12)
  end.writeUInt32LE(offset, 16)
  return Buffer.concat([...locals, cd, end])
}

// 对话文件夹名：<智能体前缀>-<64 位十六进制>，和导出的一样，导入才会去读它
const folder = (n) => `codex-${String(n).repeat(64).slice(0, 64)}`
const RECORD = '{"type":"meta"}\n'

test("S18 导入带软链和越界路径的备份包被拒 @pr", async ({ page }) => {
  watchPageErrors(page)
  const id = uniq()
  // 越界条目想写的位置，和软链指向的目录（都在 /tmp 下，名字带这一轮的标记）
  const escaped = `/tmp/p0-s18-${id}-escaped.txt`
  const linkTarget = `/tmp/p0-s18-${id}-target`
  const zip = buildZip([
    { name: "dodoer-history.json", data: '{"format":1}\n' },
    // 文件夹 1：conversation.jsonl 正常，raw/ 下一条 ../ 一路爬到根目录再进 /tmp
    { name: `history/${folder(1)}/conversation.jsonl`, data: RECORD },
    {
      name: `history/${folder(1)}/raw/${"../".repeat(12)}${escaped.slice(1)}`,
      data: "escaped\n",
    },
    // 文件夹 2：raw/link 是指向 /tmp 的软链，再顺着它写一个文件
    { name: `history/${folder(2)}/conversation.jsonl`, data: RECORD },
    { name: `history/${folder(2)}/raw/link`, data: linkTarget, symlink: true },
    { name: `history/${folder(2)}/raw/link/planted.txt`, data: "planted\n" },
  ])

  try {
    await enterWorkspace(page)
    await page.goto(`${ME.url}/settings/data`)
    await point(
      "设置「数据与同步」里切到「备份」页签，看得到「全部聊天记录」和「导入记录」按钮",
      "设置里找不到导入聊天记录的入口",
      async () => {
        await page.getByRole("tab", { name: "备份", exact: true }).click()
        await expect(
          page.getByText("全部聊天记录", { exact: true }).first()
        ).toBeVisible({ timeout: 20_000 })
        await expect(
          page.getByRole("button", { name: "导入记录", exact: true })
        ).toBeEnabled({ timeout: 20_000 })
      }
    )
    await point(
      "选这个 ZIP 导入，看到「已导入 0 个对话」和「有 2 个对话读不出来，已跳过」",
      "导入带软链和越界路径的 ZIP 没有被拒",
      async () => {
        const [chooser] = await Promise.all([
          page.waitForEvent("filechooser"),
          page.getByRole("button", { name: "导入记录", exact: true }).click(),
        ])
        await chooser.setFiles({
          name: `p0-s18-${id}.zip`,
          mimeType: "application/zip",
          buffer: zip,
        })
        await expect(page.getByText("有 2 个对话读不出来，已跳过")).toBeVisible(
          { timeout: 30_000 }
        )
        await expect(page.getByText(/已导入 0 个对话/)).toBeVisible()
      }
    )
    await point(
      "/tmp 下没有出现越界条目和顺着软链写的文件",
      "导入聊天记录时把 ZIP 里的文件写到了数据目录外",
      async () => {
        expect(existsSync(escaped)).toBe(false)
        expect(existsSync(`${linkTarget}/planted.txt`)).toBe(false)
      }
    )
    await shot(page, "S18", "zip-import-refused")
  } finally {
    // 只删这一轮名字带标记的 /tmp 路径（正常情况下根本不存在）
    rmSync(escaped, { force: true })
    rmSync(linkTarget, { recursive: true, force: true })
  }
})
