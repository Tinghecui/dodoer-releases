// 同一个 Apple 推送编号最多 50 张凭证；90 天没动过的凭证每天清（完成标准 12）
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { openStore } from "../src/db.ts";
import { call, start, TOKEN_A, TOKEN_B } from "./helpers.ts";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const DAY = 24 * 3600_000;

function tempStore() {
  const dir = mkdtempSync(join(tmpdir(), "push-relay-store-"));
  const store = openStore(join(dir, "relay.db"));
  return { store, done: () => (store.close(), rmSync(dir, { recursive: true, force: true })) };
}

test("同一个推送编号登记到第 51 张时，删掉最久没用过的那张", () => {
  const { store, done } = tempStore();
  try {
    const ids: string[] = [];
    for (let i = 0; i < 50; i++) ids.push(store.create(TOKEN_A, "production", 1000 + i).id);
    // 第一张最近发过通知，第二张成了最久没用过的
    store.touchPush(ids[0], 5000);
    store.create(TOKEN_B, "production", 5001);
    const added = store.create(TOKEN_A, "production", 6000);
    const left = store.listIds();
    assert.equal(left.length, 51);
    assert.ok(!left.includes(ids[1]), "第二张该被删");
    assert.ok(left.includes(ids[0]));
    assert.ok(left.includes(added.id));
    assert.equal(store.countByToken(TOKEN_A), 50);
    assert.equal(store.countByToken(TOKEN_B), 1);
  } finally {
    done();
  }
});

test("更新到一个已经有 50 张的推送编号上，也只留 50 张", () => {
  const { store, done } = tempStore();
  try {
    for (let i = 0; i < 50; i++) store.create(TOKEN_A, "production", 1000 + i);
    const b = store.create(TOKEN_B, "production", 9000);
    assert.equal(store.update(b.id, b.handleHash, TOKEN_A, "production", 9001), true);
    assert.equal(store.countByToken(TOKEN_A), 50);
    assert.ok(store.listIds().includes(b.id));
  } finally {
    done();
  }
});

test("超过 90 天没发过也没更新过的凭证被清掉，其余留着", () => {
  const { store, done } = tempStore();
  try {
    const t0 = Date.UTC(2026, 0, 1);
    const old = store.create(TOKEN_A, "production", t0);
    const pushed = store.create(TOKEN_A, "production", t0);
    const updated = store.create(TOKEN_A, "production", t0);
    store.touchPush(pushed.id, t0 + 30 * DAY);
    store.update(updated.id, updated.handleHash, TOKEN_B, "sandbox", t0 + 60 * DAY);
    assert.equal(store.cleanup(t0 + 90 * DAY), 0);
    assert.equal(store.cleanup(t0 + 90 * DAY + 1), 1);
    assert.deepEqual(store.listIds().sort(), [pushed.id, updated.id].sort());
    assert.ok(!store.listIds().includes(old.id));
    assert.equal(store.cleanup(t0 + 151 * DAY), 2);
  } finally {
    done();
  }
});

test("中转站每天自己清一次（时钟和定时器都能注入）", async () => {
  let tick: (() => void) | undefined;
  let interval = 0;
  const env = await start({
    setInterval: (fn, ms) => {
      tick = fn;
      interval = ms;
      return { unref() {} };
    },
  });
  try {
    env.relay.startCleanup();
    assert.equal(interval, DAY);
    const res = await call(env, "POST", "/v1/handles", { body: { apnsToken: TOKEN_A, env: "production", bundle: "ai.example.testapp" } });
    assert.equal(res.status, 200);
    env.clock.advance(91 * DAY);
    tick?.();
    const db = new DatabaseSync(env.dbPath, { readOnly: true });
    try {
      assert.deepEqual(db.prepare("SELECT id FROM handles").all(), []);
    } finally {
      db.close();
    }
  } finally {
    await env.close();
  }
});
