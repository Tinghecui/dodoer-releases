import { readFileSync } from "node:fs"
import { resolve } from "node:path"
import { describe, expect, it } from "vitest"

// 只在开发时用的命令行工具不能放进正式依赖：`pnpm audit --prod` 会把它们
// 整条依赖链（以及上面的漏洞）算进运行时。
const DEV_ONLY_TOOLS = ["shadcn"]

interface PackageJson {
  dependencies?: Record<string, string>
  devDependencies?: Record<string, string>
}

const pkg = JSON.parse(
  readFileSync(resolve(__dirname, "../../package.json"), "utf8")
) as PackageJson

describe("package.json 依赖分组", () => {
  it.each(DEV_ONLY_TOOLS)("%s 只在 devDependencies 里", (name) => {
    expect(Object.keys(pkg.dependencies ?? {})).not.toContain(name)
    expect(Object.keys(pkg.devDependencies ?? {})).toContain(name)
  })
})
