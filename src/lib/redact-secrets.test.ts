import { describe, expect, it } from "vitest"

import { redactSecrets } from "./redact-secrets"

const TOKEN = "3b1bc30f-6b6c-4d1d-afe2-2e92f54ba95c"

describe("redactSecrets", () => {
  it.each([
    [`"CODEG_MCP_TOKEN":"${TOKEN}"`, `"CODEG_MCP_TOKEN":"<redacted>"`],
    [
      `\\"CODEG_MCP_TOKEN\\":\\"${TOKEN}\\"`,
      `\\"CODEG_MCP_TOKEN\\":\\"<redacted>\\"`,
    ],
    [
      `CODEG_MCP_TOKEN=${TOKEN} codeg-mcp`,
      "CODEG_MCP_TOKEN=<redacted> codeg-mcp",
    ],
    [
      `codeg-mcp --token ${TOKEN} --features x`,
      "codeg-mcp --token <redacted> --features x",
    ],
    [`--api-key=sk-made-up`, "--api-key=<redacted>"],
    [`--token "${TOKEN}" --x`, `--token "<redacted>" --x`],
    ["--password 'hunter2'", "--password '<redacted>'"],
    [`--token="${TOKEN}"`, `--token="<redacted>"`],
    [
      `{"cmd":"run --api-key \\"sk-made-up\\" now"}`,
      `{"cmd":"run --api-key \\"<redacted>\\" now"}`,
    ],
    ["password: hunter2", "password: <redacted>"],
    ["Authorization: Bearer abc.def", "Authorization: Bearer <redacted>"],
    // 中文标点和汉字不算值的一部分（#3105）：顿号连着的下一段不能被一起吞掉
    [
      `password=abc123、--token "abc"、api_key: sk-test-123、Authorization: Bearer abc.def.ghi、我的网站是 https://example.test/path`,
      `password=<redacted>、--token "<redacted>"、api_key: <redacted>、Authorization: Bearer <redacted>、我的网站是 https://example.test/path`,
    ],
    ["token=abc，下一句", "token=<redacted>，下一句"],
    ["--token abc。然后", "--token <redacted>。然后"],
    ["api_key: “sk-made-up”", "api_key: “<redacted>”"],
    ["password=「hunter2」", "password=「<redacted>」"],
    ["--token “abc”", "--token “<redacted>”"],
    // 汉字仍算值的一部分：中文写的密码照样遮掉
    ["password=中文密码", "password=<redacted>"],
  ])("hides the secret in %s", (input, expected) => {
    expect(redactSecrets(input)).toBe(expected)
  })

  it("keeps a JSON document parseable", () => {
    const json = JSON.stringify({ env: { CODEG_MCP_TOKEN: TOKEN }, n: 1 })
    expect(JSON.parse(redactSecrets(json))).toEqual({
      env: { CODEG_MCP_TOKEN: "<redacted>" },
      n: 1,
    })
  })

  it.each([
    [
      `{"args":["--token-file","/tmp/codeg-mcp-abc.token"]}`,
      `{"args":["--token-file","<redacted>"]}`,
    ],
    [
      `[\\"--token-file\\",\\"/tmp/codeg-mcp-abc.token\\"]`,
      `[\\"--token-file\\",\\"<redacted>\\"]`,
    ],
    [`["--token", "${TOKEN}", "--x"]`, `["--token", "<redacted>", "--x"]`],
    [`['--api-key','sk-made-up']`, `['--api-key','<redacted>']`],
  ])("hides the flag value in a JSON array: %s", (input, expected) => {
    expect(redactSecrets(input)).toBe(expected)
  })

  // 命令以 --token 结尾时，紧跟着的是下一个对象键，不是参数值（#3138）。
  it("keeps the next JSON key when a command ends with a secret flag", () => {
    const json = JSON.stringify({
      command: "ps -eo args | grep -A1 -- --token",
      description: "Extract token",
    })
    const out = redactSecrets(json)
    expect(JSON.parse(out)).toEqual({
      command: "ps -eo args | grep -A1 -- --token",
      description: "Extract token",
    })
    const escaped = JSON.stringify(json)
    expect(JSON.parse(JSON.parse(redactSecrets(escaped)))).toEqual(
      JSON.parse(json)
    )
  })

  it("hides the token file in a ps line with --mcp-config JSON", () => {
    const line =
      `1234 devuser claude --mcp-config {"mcpServers":{"codeg":` +
      `{"command":"/opt/x/codeg-mcp","args":["--token-file",` +
      `"/tmp/codeg-mcp-7b1079e9.token","--features","x"]}}}`
    const out = redactSecrets(line)
    expect(out).not.toContain("/tmp/codeg-mcp-7b1079e9.token")
    const json = JSON.parse(out.slice(out.indexOf("{")))
    expect(json.mcpServers.codeg.args).toEqual([
      "--token-file",
      "<redacted>",
      "--features",
      "x",
    ])
  })

  // 值不跨行、反引号算值的结尾（#3162）：Markdown 代码块的结束符、行内代码收尾的
  // 反引号不能被当成密钥遮掉
  it.each([
    ["echo hello -- --token\n```", "echo hello -- --token\n```"],
    ["```\nhello -- --token\n```\n", "```\nhello -- --token\n```\n"],
    [
      "`echo --token abcdEFGH12345678wxyz`，输出为：",
      "`echo --token <redacted>`，输出为：",
    ],
    ["password:\n```", "password:\n```"],
    ["api_key =\r\nnext line", "api_key =\r\nnext line"],
    ["`password=hunter2` 是示例", "`password=<redacted>` 是示例"],
  ])("keeps markdown fences and backticks in %j", (input, expected) => {
    expect(redactSecrets(input)).toBe(expected)
  })

  it("still hides a flag value split across lines in a pretty JSON array", () => {
    const json = JSON.stringify({ args: ["--token", TOKEN] }, null, 2)
    expect(JSON.parse(redactSecrets(json))).toEqual({
      args: ["--token", "<redacted>"],
    })
  })

  it.each([
    "Output tokens: 1234",
    "see the token file next door",
    "max_tokens = 4096",
    "/home/devuser/project/src/token.rs",
    "https://example.test/path?q=1",
  ])("leaves %s alone", (input) => {
    expect(redactSecrets(input)).toBe(input)
  })
})
