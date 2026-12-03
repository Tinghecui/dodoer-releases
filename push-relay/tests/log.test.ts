// 日志每个请求一行；日志和数据库里都不出现标题、路径、密文、凭证明文（完成标准 13）
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { call, register, start, TOKEN_A } from "./helpers.ts";

test("每个请求一行：方法、路由模板、状态码、凭证 id、来源地址、耗时", async () => {
  const env = await start();
  try {
    const a = await register(env);
    env.logs.length = 0;
    await call(env, "PUT", `/v1/handles/${a.id}`, { handle: a.handle, body: { apnsToken: TOKEN_A, env: "sandbox" } });
    await call(env, "GET", "/healthz");
    await call(env, "GET", "/no/such/path-secret");
    assert.equal(env.logs.length, 3);
    const [put, health, missing] = env.logs.map((l) => JSON.parse(l));
    assert.equal(put.method, "PUT");
    assert.equal(put.route, "/v1/handles/{id}");
    assert.equal(put.status, 200);
    assert.equal(put.id, a.id);
    assert.equal(put.ip, "127.0.0.1");
    assert.equal(typeof put.ms, "number");
    assert.equal(health.route, "/healthz");
    assert.equal(health.id, undefined);
    assert.equal(missing.status, 404);
    // 不认识的路径也不记原始路径
    assert.ok(!env.logs[2].includes("path-secret"));
    assert.ok(!env.logs.join("\n").includes(a.handle));
  } finally {
    await env.close();
  }
});

test("带特殊标记的标题、路径、密文：日志和数据库文件里都搜不到", async () => {
  // 用假的 Apple 客户端，让内容真的拼出来、发出去，成功后还会写一次最近发送时间
  const sent: unknown[] = [];
  const env = await start({
    apns: {
      async send(msg) {
        sent.push(msg.payload);
        return { status: 200 };
      },
      close() {},
    },
  });
  try {
    const { handle } = await register(env);
    const mark = "MARK-7f3a9c";
    await call(env, "POST", "/v1/push", { handle, body: { kind: "finished", title: `标题${mark}`, path: `/p/${mark}`, enc: `enc${mark}` } });
    await call(env, "POST", "/v1/push", { handle, body: { kind: "awaiting", title: mark, path: `/${mark}`, toolKind: "edit", group: mark } });
    assert.equal(env.logs.length, 3);
    assert.equal(sent.length, 2);
    assert.ok(JSON.stringify(sent).includes(mark));
    assert.deepEqual(env.logs.slice(1).map((l) => JSON.parse(l).status), [200, 200]);
    const out = env.logs.join("\n");
    assert.ok(!out.includes(mark));
    assert.ok(!out.includes(handle));
    assert.ok(!out.includes(TOKEN_A));
    for (const f of [env.dbPath, `${env.dbPath}-wal`]) {
      let data: Buffer;
      try {
        data = readFileSync(f);
      } catch {
        continue;
      }
      assert.equal(data.includes(Buffer.from(mark)), false, f);
      assert.equal(data.includes(Buffer.from(handle)), false, f);
    }
  } finally {
    await env.close();
  }
});
