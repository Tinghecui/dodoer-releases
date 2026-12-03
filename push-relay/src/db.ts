// 凭证库（node:sqlite，文件权限 600）。一行一张通知凭证：
// - id：公开编号（16 位十六进制），手机靠它认出是哪台服务器的通知
// - handle_hash：凭证的 SHA-256（十六进制）。凭证明文只在登记时回给手机一次，这里不存
// - apns_token、env：Apple 推送编号和环境（production / sandbox）。推送编号只在这里，不进日志
// - created_at、updated_at、last_push_at、active_at：毫秒时间戳。active_at 是登记、更新、发通知里最晚的一次，
//   「最久没用过」和「90 天没动过」都按它算
// 通知内容（标题、路径、密文）一律不进库
import { createHash, randomBytes } from "node:crypto";
import { chmodSync, existsSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";

export const HANDLE_PREFIX = "cph_";
// 同一个 Apple 推送编号名下最多几张凭证（一台服务器一张）
export const MAX_HANDLES_PER_TOKEN = 50;
// 超过这么久没发过通知、也没更新过的凭证清掉
export const STALE_AFTER_MS = 90 * 24 * 3600_000;

export type ApnsEnv = "production" | "sandbox";

export type HandleRow = {
  id: string;
  handle_hash: string;
  apns_token: string;
  env: ApnsEnv;
  created_at: number;
  updated_at: number;
  last_push_at: number | null;
  active_at: number;
};

const MIGRATIONS = [
  `CREATE TABLE handles (
     id TEXT PRIMARY KEY,
     handle_hash TEXT NOT NULL UNIQUE,
     apns_token TEXT NOT NULL,
     env TEXT NOT NULL CHECK (env IN ('production', 'sandbox')),
     created_at INTEGER NOT NULL,
     updated_at INTEGER NOT NULL,
     last_push_at INTEGER,
     active_at INTEGER NOT NULL
   );
   CREATE INDEX handles_token ON handles(apns_token, active_at);
   CREATE INDEX handles_active ON handles(active_at);`,
];

export function hashHandle(handle: string): string {
  return createHash("sha256").update(handle).digest("hex");
}

function openDb(path: string): DatabaseSync {
  const fresh = path !== ":memory:" && !existsSync(path);
  const db = new DatabaseSync(path);
  if (fresh) chmodSync(path, 0o600);
  db.exec("PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000;");
  const { user_version: version } = db.prepare("PRAGMA user_version").get() as { user_version: number };
  for (let v = version; v < MIGRATIONS.length; v++) {
    db.exec("BEGIN");
    try {
      db.exec(MIGRATIONS[v]);
      db.exec(`PRAGMA user_version = ${v + 1}`);
      db.exec("COMMIT");
    } catch (err) {
      db.exec("ROLLBACK");
      throw err;
    }
  }
  return db;
}

export type Store = ReturnType<typeof openStore>;

export function openStore(path: string) {
  const db = openDb(path);

  function tx<T>(fn: () => T): T {
    db.exec("BEGIN IMMEDIATE");
    try {
      const out = fn();
      db.exec("COMMIT");
      return out;
    } catch (err) {
      db.exec("ROLLBACK");
      throw err;
    }
  }

  // 给这个推送编号腾出一个位置：已经有满 50 张（不算 except 那张）就删掉最久没用过的，删到剩 49 张
  function makeRoom(apnsToken: string, except: string | null): void {
    const { n } = db.prepare("SELECT count(*) AS n FROM handles WHERE apns_token = ? AND id IS NOT ?").get(apnsToken, except) as { n: number };
    const extra = n - (MAX_HANDLES_PER_TOKEN - 1);
    if (extra <= 0) return;
    db.prepare(
      `DELETE FROM handles WHERE id IN (
         SELECT id FROM handles WHERE apns_token = ? AND id IS NOT ? ORDER BY active_at ASC, created_at ASC, id ASC LIMIT ?
       )`
    ).run(apnsToken, except, extra);
  }

  return {
    // 登记一张新凭证。handle 明文只从这里回出去一次
    create(apnsToken: string, env: ApnsEnv, now: number): { id: string; handle: string; handleHash: string } {
      const id = randomBytes(8).toString("hex");
      const handle = HANDLE_PREFIX + randomBytes(32).toString("base64url");
      const handleHash = hashHandle(handle);
      tx(() => {
        makeRoom(apnsToken, null);
        db.prepare(
          "INSERT INTO handles (id, handle_hash, apns_token, env, created_at, updated_at, last_push_at, active_at) VALUES (?, ?, ?, ?, ?, ?, NULL, ?)"
        ).run(id, handleHash, apnsToken, env, now, now, now);
      });
      return { id, handle, handleHash };
    },

    findByHash(handleHash: string): HandleRow | undefined {
      return db.prepare("SELECT * FROM handles WHERE handle_hash = ?").get(handleHash) as HandleRow | undefined;
    },

    // 编号和凭证对得上才改；回 false 表示没有这一张（不区分是哪种对不上）
    update(id: string, handleHash: string, apnsToken: string, env: ApnsEnv, now: number): boolean {
      return tx(() => {
        const row = db.prepare("SELECT id FROM handles WHERE id = ? AND handle_hash = ?").get(id, handleHash);
        if (!row) return false;
        makeRoom(apnsToken, id);
        db.prepare("UPDATE handles SET apns_token = ?, env = ?, updated_at = ?, active_at = ? WHERE id = ?").run(apnsToken, env, now, now, id);
        return true;
      });
    },

    remove(id: string, handleHash: string): boolean {
      return Number(db.prepare("DELETE FROM handles WHERE id = ? AND handle_hash = ?").run(id, handleHash).changes) > 0;
    },

    // 发通知成功以后记一下（第 2 步的 POST /v1/push 用）
    touchPush(id: string, now: number): void {
      db.prepare("UPDATE handles SET last_push_at = ?, active_at = ? WHERE id = ?").run(now, now, id);
    },

    // 清掉 90 天没动过的凭证，回清了几张
    cleanup(now: number): number {
      return Number(db.prepare("DELETE FROM handles WHERE active_at < ?").run(now - STALE_AFTER_MS).changes);
    },

    listIds(): string[] {
      return (db.prepare("SELECT id FROM handles").all() as { id: string }[]).map((r) => r.id);
    },

    countByToken(apnsToken: string): number {
      return (db.prepare("SELECT count(*) AS n FROM handles WHERE apns_token = ?").get(apnsToken) as { n: number }).n;
    },

    close(): void {
      db.close();
    },
  };
}
