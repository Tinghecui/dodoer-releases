// 限速和来源地址（完成标准 10、11）
import assert from "node:assert/strict";
import { test } from "node:test";
import { clientIp } from "../src/client-ip.ts";
import { SlidingWindow } from "../src/ratelimit.ts";
import { call, register, start, TOKEN_A } from "./helpers.ts";

const MIN = 60_000;

test("滑动窗口：窗口内满了就拒，给出还要等多久；最早的一次滑出去以后又能用", () => {
  const w = new SlidingWindow(3, 10 * MIN);
  let t = 0;
  assert.equal(w.hit("k", t), 0);
  t += MIN;
  assert.equal(w.hit("k", t), 0);
  t += MIN;
  assert.equal(w.hit("k", t), 0);
  t += MIN;
  // 第一次在 0，要到 10 分钟才滑出去，现在是 3 分钟：还要 7 分钟
  assert.equal(w.hit("k", t), 7 * MIN);
  // 别的键不受影响
  assert.equal(w.hit("other", t), 0);
  t = 10 * MIN;
  assert.equal(w.hit("k", t), 0);
});

test("来源地址：对端不可信时忽略 X-Forwarded-For；可信时取最后一个值", () => {
  assert.equal(clientIp("203.0.113.7", "198.51.100.1", []), "203.0.113.7");
  assert.equal(clientIp("203.0.113.7", "198.51.100.1", ["127.0.0.1"]), "203.0.113.7");
  assert.equal(clientIp("127.0.0.1", "198.51.100.1, 198.51.100.2", ["127.0.0.1"]), "198.51.100.2");
  // IPv4 映射的 IPv6 地址按 IPv4 比
  assert.equal(clientIp("::ffff:127.0.0.1", "198.51.100.9", ["127.0.0.1"]), "198.51.100.9");
  assert.equal(clientIp("::ffff:127.0.0.1", undefined, ["127.0.0.1"]), "127.0.0.1");
  assert.equal(clientIp("127.0.0.1", " ", ["127.0.0.1"]), "127.0.0.1");
});

test("每个来源地址每小时最多登记 10 次，超了 429 rate_limited 带 Retry-After", async () => {
  const env = await start();
  try {
    for (let i = 0; i < 10; i++) await register(env);
    const res = await call(env, "POST", "/v1/handles", { body: { apnsToken: TOKEN_A, env: "production", bundle: "x" } });
    assert.equal(res.status, 429);
    assert.equal(res.body.error.code, "rate_limited");
    assert.equal(res.headers.get("retry-after"), "3600");
    env.clock.advance(60 * MIN);
    await register(env);
  } finally {
    await env.close();
  }
});

test("不可信的对端伪造 X-Forwarded-For 也算在对端地址头上", async () => {
  const env = await start({ trustedProxies: [] });
  try {
    for (let i = 0; i < 10; i++) await register(env, TOKEN_A, { "x-forwarded-for": `198.51.100.${i}` });
    const res = await call(env, "POST", "/v1/handles", {
      body: { apnsToken: TOKEN_A, env: "production", bundle: "x" },
      headers: { "x-forwarded-for": "198.51.100.200" },
    });
    assert.equal(res.status, 429);
  } finally {
    await env.close();
  }
});

test("可信的代理转来的请求按 X-Forwarded-For 的最后一个值分开算", async () => {
  const env = await start({ trustedProxies: ["127.0.0.1"] });
  try {
    for (let i = 0; i < 10; i++) await register(env, TOKEN_A, { "x-forwarded-for": "198.51.100.1" });
    const blocked = await call(env, "POST", "/v1/handles", { body: {}, headers: { "x-forwarded-for": "203.0.113.5, 198.51.100.1" } });
    assert.equal(blocked.status, 429);
    // 换一个来源就还能登记
    await register(env, TOKEN_A, { "x-forwarded-for": "198.51.100.1, 198.51.100.2" });
  } finally {
    await env.close();
  }
});

test("每张凭证每 10 分钟最多发 30 次", async () => {
  const env = await start();
  try {
    const { handle } = await register(env);
    const other = await register(env);
    for (let i = 0; i < 30; i++) {
      const r = await call(env, "POST", "/v1/push", { handle, body: { kind: "finished", path: "/x" } });
      assert.notEqual(r.status, 429, `第 ${i + 1} 次`);
    }
    env.clock.advance(MIN);
    const res = await call(env, "POST", "/v1/push", { handle, body: { kind: "finished", path: "/x" } });
    assert.equal(res.status, 429);
    assert.equal(res.body.error.code, "rate_limited");
    assert.equal(res.headers.get("retry-after"), "540");
    // 另一张凭证不受影响
    const ok = await call(env, "POST", "/v1/push", { handle: other.handle, body: { kind: "finished", path: "/x" } });
    assert.notEqual(ok.status, 429);
    env.clock.advance(9 * MIN);
    const later = await call(env, "POST", "/v1/push", { handle, body: { kind: "finished", path: "/x" } });
    assert.notEqual(later.status, 429);
  } finally {
    await env.close();
  }
});

test("每个来源地址每 10 分钟最多发 600 次（不管凭证对不对）", async () => {
  const env = await start();
  try {
    for (let i = 0; i < 600; i++) {
      const r = await call(env, "POST", "/v1/push", { handle: `cph_fake${i}`, body: { kind: "finished", path: "/x" } });
      assert.equal(r.status, 404, `第 ${i + 1} 次`);
    }
    const res = await call(env, "POST", "/v1/push", { handle: "cph_fake", body: { kind: "finished", path: "/x" } });
    assert.equal(res.status, 429);
    assert.equal(res.body.error.code, "rate_limited");
    assert.equal(res.headers.get("retry-after"), "600");
  } finally {
    await env.close();
  }
});
