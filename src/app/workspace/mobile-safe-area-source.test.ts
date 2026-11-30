import { readdirSync, readFileSync, statSync } from "node:fs"
import { join, relative, resolve } from "node:path"

import { describe, expect, it } from "vitest"

// jsdom 没有布局，这几条锁住手机上整屏高度和抽屉留白用的类名。
const root = resolve(process.cwd(), "src")
const sideDrawer = readFileSync(
  join(root, "components/ui/drawer-safe-area.ts"),
  "utf8"
)
const layout = readFileSync(join(root, "app/workspace/layout.tsx"), "utf8")

function tsxFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name)
    if (statSync(path).isDirectory()) return tsxFiles(path)
    return path.endsWith(".tsx") && !/\.test\.tsx$/.test(path) ? [path] : []
  })
}

describe("手机上整屏页面不超出屏幕", () => {
  it("src 下非测试的 tsx 不再按屏幕算整屏高度", () => {
    const hits = tsxFiles(root).flatMap((path) =>
      readFileSync(path, "utf8")
        .split("\n")
        .map((line, i) => ({ line, at: `${relative(root, path)}:${i + 1}` }))
        .filter(({ line }) => /\b(min-)?h-screen\b/.test(line))
        .map(({ at }) => at)
    )
    expect(hits).toEqual([])
  })

  it("终端抽屉的高度按动态视口算", () => {
    expect(layout).not.toMatch(/h-\[95vh\]/)
    expect(layout).toMatch(/className="h-\[95dvh\] p-0"/)
  })

  it("会话列表和右侧面板两个抽屉都带上安全区边距", () => {
    expect(layout.match(/SIDE_DRAWER_SAFE_AREA_CLASS\s*\)/g)).toHaveLength(2)
  })

  it("会话列表和右侧面板两个抽屉收在键盘以上", () => {
    // 抽屉 portal 到 body，不跟工作区根容器走；顶边跟可见区域，底边让出键盘。
    // 要带上和抽屉自带 inset-y-0 一样的 data 变体，否则优先级比不过它。
    expect(sideDrawer).toContain(
      "data-[swipe-axis=x]:top-[var(--app-vv-top,0px)]"
    )
    expect(sideDrawer).toContain(
      "data-[swipe-axis=x]:bottom-[var(--app-kbd-lift,0px)]"
    )
  })
})

describe("桌面布局左下角的状态小条", () => {
  it("离底边的距离加上底部安全区，没有安全区时仍是 0.875rem", () => {
    const capsule = layout.match(
      /data-status-capsule="left"\s+className="([^"]+)"/
    )
    expect(capsule).not.toBeNull()
    const cls = capsule![1]
    expect(cls).toContain(
      "bottom-[calc(0.875rem+env(safe-area-inset-bottom,0px))]"
    )
    expect(cls).not.toContain("bottom-[0.875rem]")
  })
})
