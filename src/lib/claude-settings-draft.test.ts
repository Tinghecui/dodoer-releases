import { readFileSync } from "node:fs"
import { join } from "node:path"

import { describe, expect, it } from "vitest"

import type {
  ClaudeEnvChange,
  ClaudeEnvRow,
  ClaudeSettingsView,
} from "@/lib/claude-settings-api"
import {
  configTextProblem,
  draftedLoss,
  draftedSave,
  draftedValue,
  EMPTY_CLAUDE_DRAFT,
  isSecretEnvName,
  MASKED_SECRET,
  parseEnvLines,
  rebaseDraft,
  SECRET_LAST_WORDS,
  SECRET_NEEDLES,
  shortPath,
  tableRows,
  textEdited,
  withEnvChange,
  type ClaudeDraft,
} from "@/lib/claude-settings-draft"

const row = (
  name: string,
  value: string,
  over: Partial<ClaudeEnvRow> = {}
): ClaudeEnvRow => ({
  name,
  value,
  source: "workbench",
  hidden: null,
  managed: false,
  leftover: false,
  badName: false,
  ...over,
})

const RELAY_FILE = "/home/me/.claudr/settings.json"

function view(over: Partial<ClaudeSettingsView> = {}): ClaudeSettingsView {
  return {
    relay: true,
    configFile: RELAY_FILE,
    configFileProblem: null,
    configJson: "{}",
    env: [],
    officialFile: "/home/me/.claude/settings.json",
    unused: [],
    ...over,
  }
}

const drafted = (over: Partial<ClaudeDraft>): ClaudeDraft => ({
  ...EMPTY_CLAUDE_DRAFT,
  ...over,
})
const changes = (...list: ClaudeEnvChange[]) =>
  new Map(list.map((change) => [change.name, change]))
const text = (doc: unknown) => JSON.stringify(doc, null, 2)
const config = (base: unknown, edited: string | object) => ({
  file: RELAY_FILE,
  base: text(base),
  text: typeof edited === "string" ? edited : text(edited),
  clashes: [],
})
/** What `mine` becomes once `base` has become `theirs`. */
const merged = (base: unknown, mine: object, theirs: unknown) => {
  const { draft } = rebaseDraft(
    drafted({ config: config(base, mine) }),
    view({ configJson: text(theirs) })
  )
  const { text: result, clashes } = draft.config!
  return { now: JSON.parse(result) as unknown, clashes }
}

describe("what a save sends", () => {
  it("nothing while nothing changed", () => {
    const now = view({ env: [row("A", "1")], configJson: text({ a: 1 }) })
    expect(draftedSave(now, EMPTY_CLAUDE_DRAFT)).toBeNull()
    // A row that was started and left, and text put back as it was.
    const left = drafted({
      added: [{ id: 1, name: "", value: "" }],
      config: config({ a: 1 }, '{ "a":1 }'),
    })
    expect(draftedSave(now, left)).toBeNull()
  })

  it("a value typed back to what it was is not a change", () => {
    const now = view({ env: [row("A", "1")] })
    let draft = withEnvChange(now, EMPTY_CLAUDE_DRAFT, {
      action: "set",
      name: "A",
      value: "12",
    })
    expect(draftedValue(now, draft, "A")).toBe("12")
    draft = withEnvChange(now, draft, { action: "set", name: "A", value: "1" })
    expect(draft.env.size).toBe(0)
  })

  it("only what changed in the text, and null for a key that is gone", () => {
    const base = {
      language: "a",
      permissions: { deny: ["x"], allow: ["y"] },
      secret: MASKED_SECRET,
    }
    const save = draftedSave(
      view(),
      drafted({
        config: config(base, {
          permissions: { deny: ["x", "z"] },
          secret: MASKED_SECRET,
          model: "m",
        }),
      })
    )
    expect(save?.env).toBeUndefined()
    expect(save?.configFile).toBe(RELAY_FILE)
    expect(JSON.parse(save!.configJson!)).toEqual({
      language: null,
      permissions: { deny: ["x", "z"], allow: null },
      model: "m",
    })
  })

  it("an env pasted into the text goes to the rows", () => {
    const now = view({ env: [row("SAME", "1")], configJson: text({ a: 1 }) })
    const save = draftedSave(
      now,
      drafted({
        env: changes({ action: "remove", name: "GONE" }),
        added: [{ id: 1, name: " NEW ", value: " v " }],
        config: config(
          { a: 1 },
          { a: 1, env: { SAME: "1", NUM: 2, OBJ: {}, NONE: null } }
        ),
      })
    )
    expect(save).toEqual({
      configFile: RELAY_FILE,
      env: [
        { action: "remove", name: "GONE" },
        { action: "set", name: "NEW", value: " v " },
        { action: "set", name: "NUM", value: "2" },
      ],
    })
  })

  it("text that cannot be saved is named, not sent", () => {
    expect(configTextProblem("")).toBeNull()
    expect(configTextProblem('{"a":1}')).toBeNull()
    expect(configTextProblem("[1]")).toBe("")
    expect(configTextProblem("{")).toMatch(/JSON/)
    const bad = drafted({ config: config({}, "{") })
    expect(() => draftedSave(view(), bad)).toThrow()
  })
})

describe("text that was edited", () => {
  it("is text that says something else, or does not parse", () => {
    expect(textEdited(null)).toBe(false)
    expect(textEdited(config({ a: 1 }, '{"a":1}'))).toBe(false)
    expect(textEdited(config({ a: 1 }, { a: 2 }))).toBe(true)
    expect(textEdited(config({ a: 1 }, '{"a":'))).toBe(true)
  })
})

describe("what a save takes away whole", () => {
  const hooks = { Stop: [{ hooks: [{ type: "command", command: "x" }] }] }
  const base = { language: "a", hooks, statusLine: { command: "y" } }
  const loss = (edited: string | object, from: object = base) =>
    draftedLoss(drafted({ config: config(from, edited) }))

  it("is the file, its hooks or its status line", () => {
    expect(draftedLoss(EMPTY_CLAUDE_DRAFT)).toBeNull()
    expect(loss("")).toEqual({ file: true, keys: ["hooks", "statusLine"] })
    expect(loss("{}")).toEqual({ file: true, keys: ["hooks", "statusLine"] })
    expect(loss({ hooks: {} })).toEqual({
      file: true,
      keys: ["hooks", "statusLine"],
    })
    expect(loss({ language: "a", hooks })).toEqual({
      file: false,
      keys: ["statusLine"],
    })
    expect(loss({ ...base, hooks: {} })).toEqual({
      file: false,
      keys: ["hooks"],
    })
    expect(loss({ ...base, hooks: { Stop: [] } })).toEqual({
      file: false,
      keys: ["hooks"],
    })
    expect(loss("", { language: "a" })).toEqual({ file: true, keys: [] })
  })

  it("is nothing when only a part goes, or nothing was there", () => {
    expect(loss({ hooks, statusLine: { command: "y" } })).toBeNull()
    expect(loss({ ...base, statusLine: { command: "z" } })).toBeNull()
    expect(
      loss(
        { hooks: { Stop: hooks.Stop } },
        { hooks: { Stop: hooks.Stop, Start: hooks.Stop } }
      )
    ).toBeNull()
    expect(loss("", {})).toBeNull()
    expect(loss({ hooks: {} }, { language: "a", hooks: {} })).toEqual({
      file: true,
      keys: [],
    })
  })
})

describe("a view read again under a draft", () => {
  it("keeps the edit and takes in what changed in the file", () => {
    const draft = drafted({
      config: config(
        { language: "a", permissions: { deny: ["x"] } },
        { language: "b", permissions: { deny: ["x", "mine"] } }
      ),
    })
    const now = {
      language: "a",
      model: "m",
      permissions: { deny: ["x", "theirs"] },
    }
    const { draft: next, lostText } = rebaseDraft(
      draft,
      view({ configJson: text(now) })
    )
    expect(lostText).toBe(false)
    expect(JSON.parse(next.config!.text)).toEqual({
      language: "b",
      model: "m",
      permissions: { deny: ["x", "mine", "theirs"] },
    })
    expect(next.config!.base).toBe(text(now))
  })

  it("text that does not parse yet stays as typed", () => {
    const draft = drafted({ config: config({ a: 1 }, '{ "a": 1, "b') })
    const { draft: next } = rebaseDraft(
      draft,
      view({ configJson: text({ a: 1, c: 2 }) })
    )
    expect(next.config).toEqual(draft.config)
  })

  it("text stays while the file cannot be read, and is merged once it can", () => {
    const draft = drafted({
      env: changes({ action: "set", name: "A", value: "1" }),
      config: config({ a: 1 }, { a: 1, mine: true }),
    })
    const broken = view({ configJson: null, configFileProblem: "line 3" })
    const { draft: kept, lostText } = rebaseDraft(draft, broken)
    expect(lostText).toBe(false)
    expect(kept.config).toEqual(draft.config)
    // It cannot go into that file now; the variables can be saved.
    expect(draftedSave(broken, kept)).toEqual({
      configFile: RELAY_FILE,
      env: [{ action: "set", name: "A", value: "1" }],
    })
    const { draft: next } = rebaseDraft(
      kept,
      view({ configJson: text({ a: 1, theirs: true }) })
    )
    expect(JSON.parse(next.config!.text)).toEqual({
      a: 1,
      theirs: true,
      mine: true,
    })
  })

  it("what somebody else took out of a list, or took out whole, does not come back", () => {
    const base = { permissions: { allow: ["a", "b"], deny: ["x"] }, n: 1 }
    const mine = { permissions: { allow: ["a", "b", "c"], deny: ["x"] }, n: 1 }
    expect(
      merged(base, mine, { permissions: { allow: ["b"], deny: ["x"] }, n: 1 })
        .now
    ).toEqual({ permissions: { allow: ["b", "c"], deny: ["x"] }, n: 1 })
    expect(merged(base, mine, { permissions: { deny: ["x"] }, n: 1 }).now)
      // The list is gone with everything that was in it before.
      .toEqual({ permissions: { deny: ["x"], allow: ["c"] }, n: 1 })
    expect(merged(base, mine, { n: 1 }).now).toEqual({
      permissions: { allow: ["c"] },
      n: 1,
    })
    // Taken out here and there: nothing is left to keep.
    const less = { permissions: { allow: ["a"], deny: ["x"] }, n: 1 }
    expect(merged(base, less, { n: 1 }).now).toEqual({ n: 1 })
    // What was taken out here stays out.
    expect(
      merged(base, less, {
        permissions: { allow: ["a", "b", "z"], deny: ["x"] },
        n: 1,
      }).now
    ).toEqual({ permissions: { allow: ["a", "z"], deny: ["x"] }, n: 1 })
  })

  it("names what was changed on both sides, until the text is as the file", () => {
    const base = { model: "a", language: "x", permissions: { allow: ["a"] } }
    const mine = {
      model: "b",
      language: "y",
      permissions: { allow: ["a", "m"] },
    }
    expect(
      merged(base, mine, {
        model: "c",
        language: "y",
        permissions: { allow: ["a", "t"] },
      })
    ).toEqual({
      now: {
        model: "b",
        language: "y",
        permissions: { allow: ["a", "m", "t"] },
      },
      clashes: ["model", "permissions.allow"],
    })
    // Taken out here, changed there.
    expect(merged({ a: { b: 1 } }, {}, { a: { b: 2 } })).toEqual({
      now: {},
      clashes: ["a"],
    })
    // Only one side.
    expect(merged(base, mine, { ...base, other: 1 }).clashes).toEqual([])

    // A second change elsewhere adds to the names, and takes none away.
    const first = rebaseDraft(
      drafted({ config: config(base, mine) }),
      view({ configJson: text({ ...base, model: "c" }) })
    ).draft
    const second = rebaseDraft(
      first,
      view({ configJson: text({ ...base, model: "c", language: "z" }) })
    ).draft
    expect(second.config!.clashes).toEqual(["model", "language"])
    const back = rebaseDraft(
      second,
      view({
        configJson: text({
          ...base,
          model: "b",
          language: "y",
          permissions: { allow: ["a", "m"] },
        }),
      })
    ).draft
    expect(back.config!.clashes).toEqual([])
  })

  it("text of a file that is not in use any more is dropped, and said so", () => {
    const official = view({ configFile: "/home/me/.claude/settings.json" })
    const edited = drafted({ config: config({ a: 1 }, { a: 2 }) })
    expect(rebaseDraft(edited, official)).toMatchObject({
      draft: { config: null },
      lostText: true,
    })
    const untouched = drafted({ config: config({ a: 1 }, { a: 1 }) })
    expect(rebaseDraft(untouched, official).lostText).toBe(false)
  })

  it("drops the changes that say nothing any more", () => {
    const draft = drafted({
      env: changes(
        { action: "set", name: "TAKEN", value: "1" },
        { action: "set", name: "DONE", value: "1" },
        { action: "remove", name: "GONE" },
        { action: "useStored", name: "USED" },
        { action: "set", name: "MINE", value: "2" }
      ),
    })
    const { draft: next } = rebaseDraft(
      draft,
      view({
        env: [
          row("TAKEN", "x", { managed: true }),
          row("DONE", "1"),
          row("USED", "1"),
          row("MINE", "1"),
        ],
      })
    )
    expect([...next.env.keys()]).toEqual(["MINE"])
  })
})

describe("rows", () => {
  it("the stored value takes the place of the one that hides it", () => {
    const now = view({
      env: [row("T", "60", { source: "config_file", hidden: "30" })],
    })
    const draft = withEnvChange(now, EMPTY_CLAUDE_DRAFT, {
      action: "useStored",
      name: "T",
    })
    expect(draftedValue(now, draft, "T")).toBe("30")
    expect(draftedSave(now, draft)?.env).toEqual([
      { action: "useStored", name: "T" },
    ])
  })

  it("the table leaves out what is shown elsewhere", () => {
    const now = view({
      env: [
        row("A", "1"),
        row("CLAUDE_CONFIG_DIR", "x", { managed: true }),
        row("ANTHROPIC_MODEL", "x", { leftover: true }),
        row("SWITCH", "1"),
      ],
    })
    expect(tableRows(now, new Set(["SWITCH"])).map((r) => r.name)).toEqual([
      "A",
    ])
  })

  it("pasted lines become rows, other text does not", () => {
    expect(parseEnvLines("# c\nexport A=1\n\nB=x=y\r\nC=")).toEqual([
      { name: "A", value: "1" },
      { name: "B", value: "x=y" },
      { name: "C", value: "" },
    ])
    expect(parseEnvLines("PLAIN_NAME")).toBeNull()
    expect(parseEnvLines("")).toBeNull()
  })

  it("the home directory is shown as ~", () => {
    expect(shortPath(view(), RELAY_FILE)).toBe("~/.claudr/settings.json")
    expect(shortPath(view(), "/srv/other/settings.json")).toBe(
      "/srv/other/settings.json"
    )
    expect(shortPath(view({ officialFile: null }), RELAY_FILE)).toBe(RELAY_FILE)
  })

  // Both sides are held to `src-tauri/src/secret-names.json`: here, and in
  // `secret_names_are_the_pages` of `cowork.rs`.
  it("the same names are secret here and on the server", () => {
    const read = (path: string) =>
      readFileSync(join(process.cwd(), "src-tauri/src", path), "utf8")
    const rust = read("cowork.rs")
    const listed = (name: string) => {
      const list = new RegExp(`const ${name}: &\\[&str\\] = &\\[([^\\]]*)\\]`)
      return [...list.exec(rust)![1].matchAll(/"([^"]+)"/g)].map(
        (match) => match[1]
      )
    }
    expect(SECRET_NEEDLES).toEqual(listed("SECRET_NEEDLES"))
    expect(SECRET_LAST_WORDS).toEqual(listed("SECRET_LAST_WORDS"))
    expect(rust).toContain('include_str!("secret-names.json")')
    const names = JSON.parse(read("secret-names.json")) as Record<
      "secret" | "plain",
      string[]
    >
    for (const needle of SECRET_NEEDLES) {
      expect(names.secret.join().toLowerCase()).toContain(needle)
    }
    const lastWords = names.secret.map((name) =>
      name
        .toLowerCase()
        .split(/[^a-z0-9]+/)
        .pop()
    )
    for (const word of SECRET_LAST_WORDS) {
      expect(lastWords).toContain(word)
    }
    expect(names.secret.filter((name) => !isSecretEnvName(name))).toEqual([])
    expect(names.plain.filter(isSecretEnvName)).toEqual([])
    expect(rust).toContain(`pub const REDACTED: &str = "${MASKED_SECRET}"`)
  })

  it("a name that ends in PAT, PASS, PWD, COOKIE or HEADERS is a secret; one with the word elsewhere is not", () => {
    for (const name of [
      "GITHUB_PAT",
      "DB_PASS",
      "MYSQL_PWD",
      "SSH_PASSPHRASE",
      "JWT",
      "SESSION_COOKIE",
      "ANTHROPIC_CUSTOM_HEADERS",
      "github.pat",
      "GITHUB_PAT_",
    ]) {
      expect([name, isSecretEnvName(name)]).toEqual([name, true])
    }
    for (const name of [
      "PATH",
      "PWD",
      "_PWD_",
      "OLDPWD",
      "BYPASS_PROXY",
      "PASS_THROUGH",
      "JWT_ISSUER",
      "COOKIE_DOMAIN",
      "HEADERS_TIMEOUT",
      "ANTHROPIC_BASE_URL",
      "",
    ]) {
      expect([name, isSecretEnvName(name)]).toEqual([name, false])
    }
  })

  it("a cap on tokens and a lifetime are numbers; a list of tokens is a secret", () => {
    for (const name of [
      "MAX_THINKING_TOKENS",
      "CLAUDE_CODE_MAX_OUTPUT_TOKENS",
      "MAX_MCP_OUTPUT_TOKENS",
      "CLAUDE_CODE_API_KEY_HELPER_TTL_MS",
    ]) {
      expect([name, isSecretEnvName(name)]).toEqual([name, false])
    }
    for (const name of ["API_TOKENS", "MAXIM_TOKENS", "MAX_TOKENS_KEY"]) {
      expect([name, isSecretEnvName(name)]).toEqual([name, true])
    }
  })
})
