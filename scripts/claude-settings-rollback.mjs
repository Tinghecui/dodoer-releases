#!/usr/bin/env node
// 退回到还没有 commands/claude_settings.rs 的旧版时，起旧版之前每个用户的库各跑一次。步骤见 control/docs/codeg-runtime.md「回滚」：
//   node claude-settings-rollback.mjs <codeg.db> [家目录] [--write]
// 不带 --write 只看：列出要去掉哪些名字，用只读打开库。带 --write 要先停服务，库有人开着就不改。只打印名字，不打印值。
//
// 新版把 ~/.claude/settings.json 的 env 搬进了 agent_setting.env_json。旧版每次启动会自己再读那份文件，
// 库里那一份多余；留着的话，在旧版上换一家网关，上一家的模型名会跟过去。去掉的是：
// - 搬进来的：搬家前的备份里没有、旧版从官方那份里读得到的名字（值不变）；
// - 旧 AI 账户留给 ccr 的（记号 relay_only）：旧版不认识这个记号，会带给下一家。
// 在新版页面上自己加的变量留着。记号一起删掉，以后再升级会重新搬一次。
// 改库前把那一行备份到 ~/.codeg/backups/claude-env-rollback-*.json。
//
// 家目录从库的位置推（<家>/.codeg/codeg.db），不是跑脚本的人的。库在别处（CODEG_DATA_DIR）要写明；
// 服务带着 CODEG_HOME 跑的，这里也带上，备份在它下面。对不上、备份找不到都停下来，不猜。
// 测试：node --test scripts/claude-settings-rollback.test.mjs
import {
  chownSync,
  closeSync,
  existsSync,
  fchownSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  statSync,
  writeSync,
} from "node:fs"
import { basename, dirname, join, resolve } from "node:path"
import { DatabaseSync } from "node:sqlite"
import { fileURLToPath, pathToFileURL } from "node:url"

const USAGE =
  "用法：node claude-settings-rollback.mjs <codeg.db> [家目录] [--write]"
const NOTES = "cowork_claude_settings"
// 库里存的是 JSON 文本，带引号
const AGENT = '"claude_code"'
// ccr 起 Claude Code 之前清掉的（claude_settings.rs 的 RELAY_DROPS）：走 ccr 时旧版读回来也不起作用
const RELAY_DROPS = [
  "ANTHROPIC_API_KEY",
  "ANTHROPIC_AUTH_TOKEN",
  "ANTHROPIC_BASE_URL",
  "ANTHROPIC_BEARER_TOKEN",
  "ANTHROPIC_CUSTOM_HEADERS",
  "CLAUDE_API_KEY",
  "CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC",
]

/** 停下来，一句话说清楚；什么都没改。 */
class Stop extends Error {}
const stop = (why) => {
  throw new Stop(why)
}

const isObject = (value) =>
  !!value && typeof value === "object" && !Array.isArray(value)
const real = (path) => {
  try {
    return realpathSync(path)
  } catch {
    return null
  }
}

/** 一段 JSON 里的对象；没有是空的，读不懂、不是对象是 `null`。 */
function parsed(text) {
  try {
    const value = JSON.parse(text ?? "{}")
    return isObject(value) ? value : null
  } catch {
    return null
  }
}

/** 旧版起会话时从 ~/.claude/settings.json 的原文里拿到的变量（旧版 acp.rs 的 AgentRuntimeConfig）：
 *  有 BOM、不是 UTF-8、地址或 key 或 model 或 env 类型不对、同一项写了两种名字，都整份跳过；空的不算，前后空白去掉。 */
export function fedByOfficial(bytes) {
  let doc
  try {
    const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true })
    doc = JSON.parse(utf8.decode(bytes))
  } catch {
    return {}
  }
  if (!isObject(doc)) return {}
  const env = "env" in doc ? doc.env : {}
  if (!isObject(env)) return {}
  const fed = Object.entries(env)
  for (const [name, keys] of [
    ["ANTHROPIC_BASE_URL", ["apiBaseUrl", "api_base_url"]],
    ["ANTHROPIC_AUTH_TOKEN", ["apiKey", "api_key"]],
    [null, ["model"]],
  ]) {
    const set = keys.filter((key) => key in doc)
    if (set.length > 1) return {}
    const value = set.length === 1 ? doc[set[0]] : null
    if (value !== null && typeof value !== "string") return {}
    if (name) fed.push([name, value])
  }
  return Object.fromEntries(
    fed
      .filter(([, value]) => typeof value === "string" && value.trim())
      .map(([name, value]) => [name, value.trim()])
  )
}

/** 库的主人的家目录，和搬家备份所在的目录。 */
function places(database, givenHome) {
  const file = resolve(database)
  const inHome =
    basename(dirname(file)) === ".codeg" ? dirname(dirname(file)) : null
  if (givenHome === undefined && inHome === null)
    stop(
      `从 ${file} 看不出家目录在哪（一般是 <家目录>/.codeg/codeg.db），写在库的后面：${USAGE}`
    )
  const home = resolve(givenHome ?? inHome)
  if (givenHome !== undefined) {
    if (!real(home) || !statSync(home).isDirectory())
      stop(`没有这个家目录：${home}`)
    if (inHome !== null && real(home) !== real(inHome))
      stop(`家目录和库对不上：库是 ${inHome} 的，给的家目录是 ${home}`)
    if (statSync(home).uid !== statSync(file).uid)
      stop(`家目录和库对不上：${home} 和 ${file} 不是同一个用户的`)
  }
  return {
    home,
    backups: join(process.env.CODEG_HOME || join(home, ".codeg"), "backups"),
  }
}

/** 搬家前的那一行里的变量；没搬过东西是 null。 */
function envBefore(notes, backups) {
  // 早先的版本没记是哪一份：用最后一份
  const name =
    "backup" in notes
      ? notes.backup
      : (existsSync(backups) ? readdirSync(backups) : [])
          .filter((name) => /^claude-env-\d.*\.json$/.test(name))
          .sort()
          .at(-1)
  if (name === null) return null
  const file = name && join(backups, basename(String(name)))
  if (!file || !existsSync(file))
    stop(
      `搬过家，搬家前的备份却不在 ${backups}${name ? `（${name}）` : ""}：家目录写对了吗？服务是带着 CODEG_HOME 跑的话，这里也要带上`
    )
  const saved = parsed(readFileSync(file, "utf8"))
  const env = saved && "env_json" in saved ? parsed(saved.env_json) : null
  return env ?? stop(`搬家前的备份读不懂：${file}`)
}

/** 要去掉的名字，和旧版会读回官方那份里的值的名字。 */
function plan(env, notes, { home, backups }) {
  const before = envBefore(notes, backups)
  const file = join(home, ".claude", "settings.json")
  let official = {}
  try {
    official = fedByOfficial(readFileSync(file))
  } catch (error) {
    if (before && error.code !== "ENOENT")
      stop(`读不了 ${file}（${error.code}），不知道哪些是搬进来的`)
  }
  const moved = before
    ? Object.keys(official).filter((name) => !Object.hasOwn(before, name))
    : []
  const relay = basename(env.CLAUDE_CONFIG_DIR ?? "") === ".claudr"
  return {
    dropped: [...new Set([...moved, ...Object.keys(notes.relay_only ?? {})])]
      .filter((name) => Object.hasOwn(env, name))
      .sort(),
    // 旧版里官方那份盖过库里的
    reverted: Object.keys(official)
      .filter((name) => env[name] !== official[name])
      .filter((name) => !(relay && RELAY_DROPS.includes(name)))
      .sort(),
  }
}

/** 建在用户家里的东西归库的主人：用 root 跑时不能留下他自己写不了的目录。 */
function backUp(row, database, backups) {
  const owner = process.getuid?.() === 0 ? statSync(database) : null
  const made = mkdirSync(backups, { recursive: true, mode: 0o700 })
  if (owner && made)
    for (let dir = backups; dir.length >= made.length; dir = dirname(dir))
      chownSync(dir, owner.uid, owner.gid)
  const stamp = new Date().toISOString().replace(/\D/g, "")
  const file = openSync(
    join(backups, `claude-env-rollback-${stamp}.json`),
    "wx",
    0o600
  )
  try {
    if (owner) fchownSync(file, owner.uid, owner.gid)
    writeSync(file, JSON.stringify({ agent: "claude_code", ...row }))
    fsyncSync(file)
  } finally {
    closeSync(file)
  }
}

/** 只读打开。没有 -wal（服务正常停下来的）时按不会变的文件打开：不然 SQLite 会在旁边留下 -wal、-shm。 */
function openToLook(database) {
  const url = pathToFileURL(resolve(database))
  const wal = `${database}-wal`
  if (!existsSync(wal) || statSync(wal).size === 0)
    url.searchParams.set("immutable", "1")
  return new DatabaseSync(url, { readOnly: true })
}

/** `null`：没有搬过。 */
function rollback(database, givenHome, write) {
  if (!existsSync(database)) stop(`没有这个库：${database}`)
  if (!statSync(database).isFile()) stop(`${database} 不是一个文件。${USAGE}`)
  const db = write ? new DatabaseSync(database) : openToLook(database)
  try {
    if (write) {
      // 服务开着库就拿不到独占。读和写在同一个事务里，中间没有别人能写
      db.exec("PRAGMA locking_mode=EXCLUSIVE")
      db.exec("BEGIN EXCLUSIVE")
    }
    const tables = db
      .prepare(
        "SELECT count(*) AS n FROM sqlite_master WHERE name IN ('app_metadata', 'agent_setting')"
      )
      .get().n
    if (tables !== 2) stop(`不是 codeg 的库：${database}`)
    const raw = db
      .prepare("SELECT value FROM app_metadata WHERE key = ?")
      .get(NOTES)?.value
    if (raw === undefined) return null
    const where = places(database, givenHome)
    const row = db
      .prepare("SELECT env_json FROM agent_setting WHERE agent_type = ?")
      .get(AGENT)
    // 读不懂的那一行新版没搬过，也不去动它
    const env = parsed(row?.env_json) ?? {}
    const result = plan(env, parsed(raw) ?? {}, where)
    if (!write) return result

    if (result.dropped.length > 0) {
      backUp(row, database, where.backups)
      for (const name of result.dropped) delete env[name]
      db.prepare(
        "UPDATE agent_setting SET env_json = ? WHERE agent_type = ?"
      ).run(Object.keys(env).length > 0 ? JSON.stringify(env) : null, AGENT)
    }
    db.prepare("DELETE FROM app_metadata WHERE key = ?").run(NOTES)
    db.exec("COMMIT")
    return result
  } finally {
    // 没提交的一起撤掉
    db.close()
  }
}

/** 出错时说的那句话。 */
function why(error, database) {
  if (error instanceof Stop) return error.message
  // SQLite 的错误码，低 8 位：5 BUSY、6 LOCKED，11 CORRUPT、26 NOTADB
  const code = (error.errcode ?? 0) & 0xff
  if (code === 5 || code === 6)
    return `${database} 有人开着：codeg 还在跑，先停掉再来`
  if (code === 11 || code === 26) return `不是 codeg 的库：${database}`
  return error.message
}

function main(args) {
  const unknown = args.find((arg) => arg.startsWith("-") && arg !== "--write")
  if (unknown) stop(`不认识的参数：${unknown}\n${USAGE}`)
  const write = args.includes("--write")
  const [database, home, ...rest] = args.filter((arg) => arg !== "--write")
  if (!database || rest.length > 0) stop(USAGE)
  let result
  try {
    result = rollback(database, home, write)
  } catch (error) {
    throw new Stop(why(error, database), { cause: error })
  }
  if (result === null) return console.log("没有搬过，不用退。")
  const { dropped, reverted } = result
  console.log(
    `${write ? "已去掉" : "会去掉"}：${dropped.join("、") || "（没有）"}`
  )
  if (reverted.length > 0)
    console.log(
      `起旧版以后会变回 ~/.claude/settings.json 里的值：${reverted.join("、")}`
    )
  console.log(
    write ? "记号已删，可以起旧版了。" : "没有改库；停了服务加 --write 才改。"
  )
}

if (
  process.argv[1] &&
  real(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  try {
    main(process.argv.slice(2))
  } catch (error) {
    console.error(
      error instanceof Stop ? `${error.message}\n没有改库。` : error
    )
    process.exit(1)
  }
}
