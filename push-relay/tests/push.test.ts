// POST /v1/push：字段校验、发给 Apple 的内容、Apple 结果怎么回给调用方（完成标准 7、9，以及 2 里的 503）
import assert from "node:assert/strict";
import { test } from "node:test";
import type { ApnsClient, ApnsMessage, ApnsResult } from "../src/apns.ts";
import { hashHandle } from "../src/db.ts";
import { buildPayload, parsePush } from "../src/payload.ts";
import { BUNDLE, call, register, start, TOKEN_A, TOKEN_B } from "./helpers.ts";

// 假的 Apple 客户端：记下发了什么，按 next 回
function fakeApns(next: () => ApnsResult | Promise<ApnsResult> = () => ({ status: 200 })) {
  const sent: ApnsMessage[] = [];
  const client: ApnsClient & { sent: ApnsMessage[] } = {
    sent,
    async send(msg) {
      sent.push(msg);
      return next();
    },
    close() {},
  };
  return client;
}

test("内容：跑完了、出错停下了、在等你", () => {
  const cid = "0123456789abcdef";
  assert.deepEqual(buildPayload({ kind: "finished", title: "修登录页", path: "/w/1" }, cid), {
    aps: { alert: { title: "修登录页", body: "跑完了" }, sound: "default" },
    cid,
    path: "/w/1",
  });
  assert.deepEqual(buildPayload({ kind: "errored", title: "修登录页", path: "/w/1", group: "srv-1" }, cid), {
    aps: { alert: { title: "修登录页", body: "出错停下了" }, sound: "default", "thread-id": "srv-1" },
    cid,
    path: "/w/1",
  });
  assert.deepEqual((buildPayload({ kind: "awaiting", title: "t", path: "/" }, cid) as any).aps.alert, { title: "t", body: "在等你" });
});

test("内容：在等你批权限，按工具种类写中文，不认识的写「使用工具」", () => {
  const body = (toolKind: string) => (buildPayload({ kind: "awaiting", title: "t", toolKind, path: "/" }, "c") as any).aps.alert.body;
  assert.equal(body("execute"), "在等你批权限：运行命令");
  assert.equal(body("edit"), "在等你批权限：改文件");
  assert.equal(body("delete"), "在等你批权限：删文件");
  assert.equal(body("move"), "在等你批权限：移动文件");
  assert.equal(body("read"), "在等你批权限：读文件");
  assert.equal(body("search"), "在等你批权限：搜索");
  assert.equal(body("fetch"), "在等你批权限：访问网络");
  assert.equal(body("think"), "在等你批权限：使用工具");
  // 对象原型上的键也只能写「使用工具」，不能把函数源码之类带进正文
  for (const k of ["constructor", "__proto__", "toString", "hasOwnProperty", "valueOf"]) {
    assert.equal(body(k), "在等你批权限：使用工具", k);
  }
  // 别的种类不看 toolKind
  assert.equal((buildPayload({ kind: "finished", title: "t", toolKind: "edit", path: "/" }, "c") as any).aps.alert.body, "跑完了");
});

test("内容：没有标题时标题 CoTeam、正文「有会话停下来了」", () => {
  assert.deepEqual((buildPayload({ kind: "awaiting", toolKind: "edit", path: "/x" }, "c") as any).aps.alert, {
    title: "CoTeam",
    body: "有会话停下来了",
  });
});

test("内容：带 enc 时忽略标题、加 mutable-content、原样转发 enc、不放 path", () => {
  assert.deepEqual(buildPayload({ kind: "finished", title: "秘密标题", path: "/w/1", group: "g", enc: "ZW5j" }, "cid1"), {
    aps: { alert: { title: "CoTeam", body: "有会话停下来了" }, sound: "default", "thread-id": "g", "mutable-content": 1 },
    cid: "cid1",
    enc: "ZW5j",
  });
});

test("字段校验", () => {
  const ok = (b: Record<string, unknown>) => {
    const r = parsePush(b);
    assert.equal(typeof r, "object", JSON.stringify(b));
    return r as Exclude<typeof r, string>;
  };
  const bad = (b: Record<string, unknown>) => assert.equal(typeof parsePush(b), "string", JSON.stringify(b));
  ok({ kind: "finished", path: "/" });
  bad({ kind: "done", path: "/" });
  bad({ path: "/" });
  bad({ kind: "finished" });
  bad({ kind: "finished", path: "x" });
  bad({ kind: "finished", path: "//evil.example.org/x" });
  ok({ kind: "finished", path: "/" + "a".repeat(511) });
  bad({ kind: "finished", path: "/" + "a".repeat(512) });
  bad({ kind: "finished", path: 1 });
  // 标题超了截断到 120 个字
  assert.equal(ok({ kind: "finished", path: "/", title: "长".repeat(200) }).title, "长".repeat(120));
  bad({ kind: "finished", path: "/", title: 3 });
  ok({ kind: "finished", path: "/", group: "g".repeat(64) });
  bad({ kind: "finished", path: "/", group: "g".repeat(65) });
  ok({ kind: "finished", path: "/", enc: "e".repeat(3000) });
  bad({ kind: "finished", path: "/", enc: "e".repeat(3001) });
  bad({ kind: "awaiting", path: "/", toolKind: 5 });
});

test("POST /v1/push：没配 Apple 密钥回 503 apns_unconfigured", async () => {
  const env = await start({ apns: null });
  try {
    const { handle } = await register(env);
    const res = await call(env, "POST", "/v1/push", { handle, body: { kind: "finished", path: "/x" } });
    assert.equal(res.status, 503);
    assert.equal(res.body.error.code, "apns_unconfigured");
  } finally {
    await env.close();
  }
});

test("POST /v1/push：发给这张凭证的推送编号和环境，200 回 { ok: true } 并记下最近发送时间", async () => {
  const apns = fakeApns();
  const env = await start({ apns });
  try {
    const a = await register(env);
    await call(env, "PUT", `/v1/handles/${a.id}`, { handle: a.handle, body: { apnsToken: TOKEN_B, env: "sandbox" } });
    env.clock.advance(5000);
    const res = await call(env, "POST", "/v1/push", { handle: a.handle, body: { kind: "finished", title: "修登录页", path: "/w/1", group: "g1" } });
    assert.equal(res.status, 200);
    assert.deepEqual(res.body, { ok: true });
    assert.equal(apns.sent.length, 1);
    assert.equal(apns.sent[0].token, TOKEN_B);
    assert.equal(apns.sent[0].env, "sandbox");
    assert.deepEqual(apns.sent[0].payload, {
      aps: { alert: { title: "修登录页", body: "跑完了" }, sound: "default", "thread-id": "g1" },
      cid: a.id,
      path: "/w/1",
    });
    const row = env.relay.store.findByHash(hashHandle(a.handle));
    assert.equal(row?.last_push_at, env.clock.now);
  } finally {
    await env.close();
  }
});

test("POST /v1/push：字段不合规回 400，不发", async () => {
  const apns = fakeApns();
  const env = await start({ apns });
  try {
    const { handle } = await register(env);
    for (const body of [{ kind: "nope", path: "/x" }, { kind: "finished", path: "//x" }, { kind: "finished" }]) {
      const res = await call(env, "POST", "/v1/push", { handle, body });
      assert.equal(res.status, 400, JSON.stringify(body));
      assert.equal(res.body.error.code, "invalid_request");
    }
    assert.equal(apns.sent.length, 0);
  } finally {
    await env.close();
  }
});

test("Apple 回 410、400 BadDeviceToken、400 DeviceTokenNotForTopic：删掉凭证，回 410 gone", async () => {
  for (const result of [{ status: 410, reason: "Unregistered" }, { status: 400, reason: "BadDeviceToken" }, { status: 400, reason: "DeviceTokenNotForTopic" }]) {
    const env = await start({ apns: fakeApns(() => result) });
    try {
      const a = await register(env);
      const b = await register(env);
      const res = await call(env, "POST", "/v1/push", { handle: a.handle, body: { kind: "finished", path: "/x" } });
      assert.equal(res.status, 410, JSON.stringify(result));
      assert.equal(res.body.error.code, "gone");
      assert.deepEqual(env.relay.store.listIds(), [b.id]);
      const again = await call(env, "POST", "/v1/push", { handle: a.handle, body: { kind: "finished", path: "/x" } });
      assert.equal(again.status, 404);
    } finally {
      await env.close();
    }
  }
});

test("Apple 别的失败（400 别的原因、500、连不上）回 502 apns_failed，不删凭证、不重试", async () => {
  const results: (() => ApnsResult | Promise<ApnsResult>)[] = [
    () => ({ status: 400, reason: "PayloadTooLarge" }),
    () => ({ status: 500, reason: "InternalServerError" }),
    () => ({ status: 429, reason: "TooManyRequests" }),
    () => Promise.reject(new Error("connect ECONNREFUSED")),
  ];
  for (const next of results) {
    const apns = fakeApns(next);
    const env = await start({ apns });
    try {
      const a = await register(env);
      const res = await call(env, "POST", "/v1/push", { handle: a.handle, body: { kind: "finished", path: "/x" } });
      assert.equal(res.status, 502);
      assert.equal(res.body.error.code, "apns_failed");
      assert.equal(apns.sent.length, 1);
      assert.deepEqual(env.relay.store.listIds(), [a.id]);
      assert.equal(env.relay.store.findByHash(hashHandle(a.handle))?.last_push_at, null);
    } finally {
      await env.close();
    }
  }
});

test("登记时用的 bundle 和发通知无关：中转站只认凭证", async () => {
  const apns = fakeApns();
  const env = await start({ apns });
  try {
    const res = await call(env, "POST", "/v1/handles", { body: { apnsToken: TOKEN_A, env: "production", bundle: BUNDLE } });
    const push = await call(env, "POST", "/v1/push", { handle: res.body.handle, body: { kind: "errored", path: "/x" } });
    assert.equal(push.status, 200);
    assert.equal(apns.sent[0].token, TOKEN_A);
    assert.equal(apns.sent[0].env, "production");
  } finally {
    await env.close();
  }
});
