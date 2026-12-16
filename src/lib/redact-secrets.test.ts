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
    "Output tokens: 1234",
    "see the token file next door",
    "max_tokens = 4096",
    "/home/devuser/project/src/token.rs",
    "https://example.test/path?q=1",
  ])("leaves %s alone", (input) => {
    expect(redactSecrets(input)).toBe(input)
  })
})
