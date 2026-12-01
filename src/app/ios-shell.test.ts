import { readFileSync, readdirSync } from "node:fs"
import path from "node:path"
import { describe, expect, it } from "vitest"

/**
 * ios-shell.css 靠组件上的 data-* 属性认元素。属性在组件里改了名或删了，样式不会报错，
 * 只会在 iOS 应用里悄悄失效（东西又露出来），所以在这里查每个属性还有组件在用。
 */
const css = readFileSync(path.join(__dirname, "ios-shell.css"), "utf8")

function sourceFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) return sourceFiles(full)
    return /\.tsx$/.test(entry.name) && !/\.test\.tsx$/.test(entry.name)
      ? [full]
      : []
  })
}

const sources = sourceFiles(path.join(__dirname, ".."))
  .map((file) => readFileSync(file, "utf8"))
  .join("\n")

describe("ios-shell.css", () => {
  const attributes = [
    ...new Set([...css.matchAll(/\[(data-[a-z-]+)/g)].map((m) => m[1])),
  ].filter((name) => name !== "data-ios-shell" && name !== "data-slot")

  it("用到的 data-* 属性都还有组件在打", () => {
    expect(attributes.length).toBeGreaterThan(5)
    for (const name of attributes) {
      expect(sources, name).toContain(name)
    }
  })

  // iPhone 17 Pro Max 上抽屉最上面一行被灵动岛盖住过：只按屏幕圆角留白不够
  it("侧栏抽屉顶上让开灵动岛（顶部安全区）", () => {
    const rule = css.match(
      /\[data-sidebar-drawer\] > \[data-slot="drawer-content"\] \{([^}]*)\}/
    )
    expect(rule?.[1]).toMatch(
      /padding-top:\s*max\(\s*env\(safe-area-inset-top\)/
    )
  })

  it("每条规则都只在 iOS 应用里生效", () => {
    const selectors = css
      .replace(/\/\*[\s\S]*?\*\//g, "")
      .split("}")
      .map((block) => block.split("{")[0].trim())
      .filter(Boolean)
    for (const group of selectors) {
      for (const selector of group.split(",")) {
        expect(selector.trim(), selector).toMatch(/^html\[data-ios-shell\]\s/)
      }
    }
  })
})
