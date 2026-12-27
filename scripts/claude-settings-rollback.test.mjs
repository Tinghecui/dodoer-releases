// node --test scripts/claude-settings-rollback.test.mjs
import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { DatabaseSync } from "node:sqlite"
import { test } from "node:test"
import { fileURLToPath } from "node:url"
import { fedByOfficial } from "./claude-settings-rollback.mjs"

const SCRIPT = fileURLToPath(
  new URL("./claude-settings-rollback.mjs", import.meta.url)
)
const BACKUP = "claude-env-20261226-010000-b.json"

/** 一个假家目录：库在 `<家>/<data>/codeg.db`，跑过新版（有记号），备份在 `<家>/<data>/backups/`。 */
function lab(
  t,
  { env, notes = {}, before, official, data = ".codeg", wal = false }
) {
  const root = mkdtempSync(join(tmpdir(), "claude-rollback-"))
  t.after(() => rmSync(root, { recursive: true }))
  const home = join(root, "home")
  const dir = join(home, data)
  const backups = join(dir, "backups")
  mkdirSync(backups, { recursive: true })
  const database = join(dir, "codeg.db")
  const db = new DatabaseSync(database)
  if (wal) db.exec("PRAGMA journal_mode=WAL")
  db.exec("CREATE TABLE app_metadata (key TEXT, value TEXT)")
  db.exec("CREATE TABLE agent_setting (agent_type TEXT, env_json TEXT)")
  const add = db.prepare("INSERT INTO agent_setting VALUES (?, ?)")
  add.run('"claude_code"', env ? JSON.stringify(env) : null)
  add.run('"codex"', JSON.stringify({ ANTHROPIC_MODEL: "codex 的不动" }))
  if (notes)
    db.prepare("INSERT INTO app_metadata VALUES (?, ?)").run(
      "cowork_claude_settings",
      JSON.stringify({
        relay_only: {},
        backup: before ? BACKUP : null,
        ...notes,
      })
    )
  db.close()
  const copy = (name, value) =>
    writeFileSync(
      join(backups, name),
      JSON.stringify({ env_json: value && JSON.stringify(value) })
    )
  // 更早一轮升级留下的，不该用它
  copy("claude-env-20261225-010000-a.json", { MOVED: "更早的" })
  if (before) copy(BACKUP, before)
  mkdirSync(join(home, ".claude"))
  const settings = join(home, ".claude", "settings.json")
  if (official) writeFileSync(settings, official)
  const run = (args = [], extra = {}) => {
    const r = spawnSync(process.execPath, [SCRIPT, ...args], {
      encoding: "utf8",
      env: { HOME: "/nonexistent", NODE_NO_WARNINGS: "1", ...extra },
    })
    return { code: r.status, out: r.stdout.trim(), err: r.stderr.trim() }
  }
  const read = () => {
    const db = new DatabaseSync(database, { readOnly: true })
    const rows = db
      .prepare("SELECT env_json FROM agent_setting ORDER BY agent_type")
      .all()
    const noted = db.prepare("SELECT count(*) AS n FROM app_metadata").get().n
    db.close()
    return {
      row: rows[0].env_json,
      env: JSON.parse(rows[0].env_json ?? "{}"),
      codex: rows[1].env_json,
      noted,
    }
  }
  const copies = () =>
    readdirSync(backups).filter((name) => name.includes("rollback"))
  return { root, home, database, backups, settings, run, read, copies }
}

/** 停下来了：退出码不是 0，说了 `says`，没有堆栈，库没动。 */
function stopped(l, before, result, says) {
  assert.notEqual(result.code, 0, result.out)
  assert.match(result.err, says)
  assert.doesNotMatch(result.err, /\n\s+at /, "不给堆栈")
  assert.equal(result.out, "")
  assert.deepEqual(l.read(), before, "库没动")
  assert.deepEqual(l.copies(), [])
}

const MOVED = {
  env: { MINE: "0", MOVED: "1", MODEL: "旧账户", ADDED: "2", GONE: "3" },
  notes: { relay_only: { MODEL: false } },
  before: { MINE: "旧" },
  official: '{"env":{"MOVED":" 1 ","MINE":"0"}}',
}

test("去掉搬进来的和旧账户留给 ccr 的；自己加的、原来就有的留着；先备份", (t) => {
  const l = lab(t, MOVED)
  const seen = l.run([l.database])
  assert.deepEqual([seen.code, seen.err], [0, ""])
  assert.match(seen.out, /会去掉：MODEL、MOVED\n/)
  assert.deepEqual([l.read().env, l.read().noted], [MOVED.env, 1])
  assert.deepEqual(l.copies(), [], "不带 --write 不改、不备份")

  const done = l.run([l.database, "--write"])
  assert.deepEqual([done.code, done.err], [0, ""])
  assert.match(done.out, /已去掉：MODEL、MOVED\n/)
  // GONE 官方那份里已经没有了：旧版读不到它，去掉会丢
  assert.deepEqual(l.read().env, { MINE: "0", ADDED: "2", GONE: "3" })
  assert.equal(l.read().noted, 0)
  assert.equal(JSON.parse(l.read().codex).ANTHROPIC_MODEL, "codex 的不动")
  const [copy] = l.copies()
  assert.equal(statSync(join(l.backups, copy)).mode & 0o777, 0o600)
  const saved = JSON.parse(readFileSync(join(l.backups, copy), "utf8"))
  assert.deepEqual(JSON.parse(saved.env_json), MOVED.env)

  const again = l.run([l.database, "--write"])
  assert.deepEqual([again.code, again.out], [0, "没有搬过，不用退。"])
})

/** 起脚本之前装成 root：改归属只记到 stderr，不真的改。 */
const AS_ROOT = `--import=data:text/javascript,${encodeURIComponent(`
  import fs from "node:fs"
  import { syncBuiltinESMExports } from "node:module"
  process.getuid = () => 0
  fs.chownSync = (path, uid, gid) => console.error("chown", path, uid, gid)
  fs.fchownSync = (fd, uid, gid) =>
    console.error("chown", fs.readlinkSync("/proc/self/fd/" + fd), uid, gid)
  syncBuiltinESMExports()
`)}`

test(
  "用 root 跑：新建的备份目录和备份文件归库的主人，原来就有的目录不碰",
  { skip: process.platform !== "linux" },
  (t) => {
    const [uid, gid] = [process.geteuid(), process.getegid()]
    for (const there of [false, true]) {
      const l = lab(t, {
        env: { MODEL: "旧账户" },
        notes: { relay_only: { MODEL: false } },
      })
      if (!there) rmSync(l.backups, { recursive: true })
      const done = l.run([l.database, "--write"], { NODE_OPTIONS: AS_ROOT })
      assert.equal(done.code, 0, done.err)
      const file = join(l.backups, l.copies()[0])
      const given = (there ? [file] : [l.backups, file]).map(
        (path) => `chown ${path} ${uid} ${gid}`
      )
      assert.deepEqual(done.err.split("\n"), given)
    }
  }
)

test("没搬过东西的：只删记号", (t) => {
  for (const official of [undefined, "{", '{"env":{"A":"1"}}']) {
    const l = lab(t, { env: { A: "1" }, official })
    const done = l.run([l.database, "--write"])
    assert.equal(done.code, 0, done.err)
    assert.match(done.out, /已去掉：（没有）/)
    assert.deepEqual([l.read().env, l.read().noted], [{ A: "1" }, 0])
  }
  const empty = lab(t, { env: null })
  assert.equal(empty.run([empty.database, "--write"]).code, 0)
  assert.deepEqual([empty.read().env, empty.read().noted], [{}, 0])
})

test("服务还在跑（库有人开着）：不改，说先停", (t) => {
  for (const wal of [true, false]) {
    const l = lab(t, { ...MOVED, wal })
    const held = new DatabaseSync(l.database)
    held.prepare("SELECT count(*) FROM app_metadata").get()
    if (!wal) held.exec("BEGIN; SELECT * FROM app_metadata")
    const before = l.read()
    stopped(l, before, l.run([l.database, "--write"]), /还在跑/)
    assert.equal(l.run([l.database]).code, 0, "只看不用停")
    held.close()
    assert.equal(l.run([l.database, "--write"]).code, 0)
    assert.equal(l.read().noted, 0)
  }
})

test("只看不动：家目录里一个字节都不变", (t) => {
  const l = lab(t, { ...MOVED, wal: true })
  const all = () =>
    readdirSync(l.home, { recursive: true, withFileTypes: true })
      .filter((one) => one.isFile())
      .map((one) => join(one.parentPath, one.name))
      .sort()
      .map((file) => [file, readFileSync(file, "hex"), statSync(file).mtimeMs])
  const before = all()
  assert.equal(l.run([l.database]).code, 0)
  assert.deepEqual(all(), before)
})

test("上次没停干净、改动还在 -wal 里的：看得到，也不合进主文件", (t) => {
  const l = lab(t, { ...MOVED, wal: true })
  const files = [l.database, `${l.database}-wal`]
  const db = new DatabaseSync(l.database)
  db.prepare("UPDATE agent_setting SET env_json = ? WHERE agent_type = ?").run(
    '{"MODEL":"旧账户"}',
    '"claude_code"'
  )
  const killed = files.map((file) => readFileSync(file))
  db.close()
  files.forEach((file, i) => writeFileSync(file, killed[i]))
  assert.match(l.run([l.database]).out, /会去掉：MODEL\n/)
  assert.deepEqual(
    files.map((file) => readFileSync(file)),
    killed
  )
  assert.equal(l.run([l.database, "--write"]).code, 0)
  // 一个不剩：和从来没存过一样
  assert.equal(l.read().row, null)
})

test("家目录从库的位置推；给了但对不上、不存在：停", (t) => {
  const l = lab(t, MOVED)
  const other = join(l.root, "admin")
  mkdirSync(other)
  const before = l.read()
  for (const write of [[], ["--write"]]) {
    // HOME 是跑脚本的人的，和库的主人无关
    for (const [home, says] of [
      [other, /家目录和库对不上/],
      [join(l.root, "missing"), /没有这个家目录/],
      [l.settings, /没有这个家目录/],
    ])
      stopped(l, before, l.run([l.database, home, ...write]), says)
  }
  assert.deepEqual(readdirSync(other), [], "没往别人家里写")
  assert.equal(l.run([l.database, l.home, "--write"], { HOME: other }).code, 0)
  assert.deepEqual(readdirSync(other), [])
  assert.deepEqual(l.read().env, { MINE: "0", ADDED: "2", GONE: "3" })
})

test("库不在 .codeg 里（CODEG_DATA_DIR、CODEG_HOME）：家目录要写明，备份按 CODEG_HOME 找", (t) => {
  const l = lab(t, { ...MOVED, data: "alt" })
  const before = l.read()
  stopped(l, before, l.run([l.database]), /家目录/)
  // 备份不在 <家>/.codeg/backups
  stopped(l, before, l.run([l.database, l.home, "--write"]), /CODEG_HOME/)
  const env = { CODEG_HOME: join(l.home, "alt") }
  assert.match(l.run([l.database, l.home], env).out, /会去掉：MODEL、MOVED\n/)
  assert.equal(l.run([l.database, l.home, "--write"], env).code, 0)
  assert.equal(l.copies().length, 1)
  assert.equal(existsSync(join(l.home, ".codeg")), false)
})

test(
  "家目录是别人的：停",
  { skip: process.getuid?.() === 0 || process.platform === "win32" },
  (t) => {
    const l = lab(t, { ...MOVED, data: "alt" })
    const env = { CODEG_HOME: join(l.home, "alt") }
    // 这里从库的位置推不出家目录，只能看主人
    const result = l.run([l.database, "/usr", "--write"], env)
    stopped(l, l.read(), result, /不是同一个用户/)
  }
)

test("记号里有搬家前的备份，备份却不在或读不懂：停", (t) => {
  const l = lab(t, MOVED)
  const before = l.read()
  const file = join(l.backups, BACKUP)
  const text = readFileSync(file, "utf8")
  for (const broken of [
    null,
    "{",
    "[]",
    '{"env_json":"{"}',
    '{"env_json":"[]"}',
  ]) {
    if (broken === null) rmSync(file)
    else writeFileSync(file, broken)
    stopped(l, before, l.run([l.database, "--write"]), /备份/)
    stopped(l, before, l.run([l.database]), /备份/)
  }
  writeFileSync(file, text)
  assert.equal(l.run([l.database, "--write"]).code, 0)
  // 库里原来什么都没有的，备份里是 null
  const none = lab(t, { ...MOVED, before: {} })
  writeFileSync(join(none.backups, BACKUP), '{"env_json":null}')
  assert.match(none.run([none.database]).out, /会去掉：MINE、MODEL、MOVED\n/)
})

test("记号没说备份是哪份（早先的版本写的）：用最后一份，一份都没有就停", (t) => {
  const l = lab(t, { ...MOVED, notes: { relay_only: {}, backup: undefined } })
  assert.match(l.run([l.database]).out, /会去掉：MOVED\n/)
  const none = lab(t, {
    ...MOVED,
    notes: { relay_only: {}, backup: undefined },
  })
  rmSync(none.backups, { recursive: true })
  const { code, err } = none.run([none.database, "--write"])
  assert.notEqual(code, 0)
  assert.match(err, /备份/)
  assert.equal(none.read().noted, 1)
})

test("参数不认识、多了、写反了，库不对：停，什么都不建", (t) => {
  const l = lab(t, MOVED)
  const before = l.read()
  stopped(l, before, l.run([l.database, "--wirte"]), /不认识的参数：--wirte/)
  stopped(l, before, l.run([l.database, "-w"]), /不认识的参数：-w/)
  stopped(l, before, l.run([l.database, l.home, l.home]), /用法/)
  stopped(l, before, l.run([]), /用法/)
  stopped(l, before, l.run([l.home, l.database]), /不是一个文件/)
  const missing = join(l.home, ".codeg", "other.db")
  stopped(l, before, l.run([missing, "--write"]), /没有这个库/)
  assert.equal(existsSync(missing), false)
  for (const [name, text] of [
    ["empty.db", ""],
    ["text.db", "不是库"],
  ]) {
    const file = join(l.home, ".codeg", name)
    writeFileSync(file, text)
    for (const write of [[], ["--write"]])
      stopped(l, before, l.run([file, ...write]), /不是 codeg 的库/)
    assert.equal(readFileSync(file, "utf8"), text)
  }
})

test("官方那份按旧版的读法", () => {
  const read = (text) => fedByOfficial(Buffer.from(text))
  assert.deepEqual(
    read(
      '{"env":{"A":" 1 ","EMPTY":"","BLANK":" ","N":5,"NULL":null},"apiBaseUrl":" u ","api_key":"k","model":null}'
    ),
    { A: "1", ANTHROPIC_BASE_URL: "u", ANTHROPIC_AUTH_TOKEN: "k" }
  )
  // 旧版整份跳过的
  for (const text of [
    '\uFEFF{"env":{"A":"1"}}',
    '{"env":{"A":"1"},"model":5}',
    '{"env":{"A":"1"},"apiBaseUrl":["x"]}',
    '{"env":{"A":"1"},"api_key":true}',
    '{"env":{"A":"1"},"apiKey":"a","api_key":"b"}',
    '{"env":null,"apiKey":"k"}',
    '{"env":["A"],"apiKey":"k"}',
    '{"env":{"A":"1"}',
    "[]",
    "",
  ])
    assert.deepEqual(read(text), {}, text)
  assert.deepEqual(
    fedByOfficial(
      Buffer.from([...Buffer.from('{"env":{"A":"'), 0xff, 0x22, 0x7d, 0x7d])
    ),
    {},
    "不是 UTF-8"
  )
})

test("官方那份旧版读不了、写成空的：那些名字留着", (t) => {
  const bom = lab(t, { ...MOVED, official: "\uFEFF" + MOVED.official })
  assert.match(bom.run([bom.database]).out, /会去掉：MODEL\n/)
  const empty = lab(t, { ...MOVED, official: '{"env":{"MOVED":" "}}' })
  assert.match(empty.run([empty.database]).out, /会去掉：MODEL\n/)
})

test("官方那份读不了：搬过的停；没搬过的照退", (t) => {
  const l = lab(t, { ...MOVED, official: undefined })
  mkdirSync(l.settings)
  stopped(
    l,
    l.read(),
    l.run([l.database, "--write"]),
    /读不了 .*settings\.json/
  )
  const none = lab(t, { env: { A: "1" } })
  mkdirSync(none.settings)
  assert.equal(none.run([none.database, "--write"]).code, 0)
  assert.equal(none.read().noted, 0)
})

test("新版里改过、删掉的，旧版会读回官方那份里的：单独列出来", (t) => {
  const l = lab(t, {
    env: { MOVED: "新版里改了", SAME: "1", BOTH: "改了" },
    before: { BOTH: "0" },
    official: '{"env":{"MOVED":"1","SAME":" 1 ","BOTH":"0","DELETED":"x"}}',
  })
  const back =
    /会变回 ~\/\.claude\/settings\.json 里的值：BOTH、DELETED、MOVED(\n|$)/
  assert.match(l.run([l.database]).out, back)
  assert.match(l.run([l.database, "--write"]).out, back)
  const none = lab(t, MOVED)
  assert.doesNotMatch(none.run([none.database]).out, /会变回/)
})

test("走 ccr 时它清掉的那些不列；没走 ccr 的列", (t) => {
  const official = '{"env":{"ANTHROPIC_BASE_URL":"u","CLAUDE_CONFIG_DIR":"/x"}}'
  const on = lab(t, { env: { CLAUDE_CONFIG_DIR: "/h/.claudr" }, official })
  assert.doesNotMatch(on.run([on.database]).out, /ANTHROPIC_BASE_URL/)
  assert.match(on.run([on.database]).out, /会变回.*CLAUDE_CONFIG_DIR/)
  const off = lab(t, { env: { A: "1" }, official })
  assert.match(off.run([off.database]).out, /会变回.*ANTHROPIC_BASE_URL/)
})

test("备份写不进去：库不动", (t) => {
  const l = lab(t, MOVED)
  const before = l.read()
  const away = join(l.root, "away")
  renameSync(l.backups, away)
  writeFileSync(l.backups, "占着名字的文件")
  const r = l.run([l.database, "--write"])
  assert.notEqual(r.code, 0)
  assert.doesNotMatch(r.err, /\n\s+at /)
  assert.deepEqual(l.read(), before)
})
