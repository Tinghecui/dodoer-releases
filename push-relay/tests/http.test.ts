// HTTP 层：健康检查、统一的错误格式、请求体大小、不认识的路由、没配 Apple 密钥时 POST /v1/push 回 503（完成标准 2、3）
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { call, register, start, type Env } from "./helpers.ts";

let env: Env;
before(async () => {
  env = await start();
});
after(() => env.close());

function assertError(body: any, code: string) {
  assert.equal(body.error.code, code);
  assert.equal(typeof body.error.message, "string");
  assert.ok(body.error.message.length > 0);
  // 说明是中文
  assert.match(body.error.message, /[一-鿿]/);
}

test("GET /healthz 回 { ok: true }", async () => {
  const res = await call(env, "GET", "/healthz");
  assert.equal(res.status, 200);
  assert.deepEqual(res.body, { ok: true });
  assert.match(res.headers.get("content-type") ?? "", /application\/json/);
});

test("不认识的路径回 404 not_found，方法不对回 405", async () => {
  const a = await call(env, "GET", "/nope");
  assert.equal(a.status, 404);
  assertError(a.body, "not_found");
  const b = await call(env, "GET", "/v1/handles");
  assert.equal(b.status, 405);
  assertError(b.body, "method_not_allowed");
});

test("请求体超过 8 KB 回 413", async () => {
  const res = await call(env, "POST", "/v1/handles", { raw: JSON.stringify({ pad: "x".repeat(9000) }), headers: { "content-type": "application/json" } });
  assert.equal(res.status, 413);
  assertError(res.body, "too_large");
});

test("不是合法 JSON 回 400 invalid_request", async () => {
  const res = await call(env, "POST", "/v1/handles", { raw: "{nope", headers: { "content-type": "application/json" } });
  assert.equal(res.status, 400);
  assertError(res.body, "invalid_request");
  const arr = await call(env, "POST", "/v1/handles", { body: [1, 2] });
  assert.equal(arr.status, 400);
  assertError(arr.body, "invalid_request");
});

test("POST /v1/push：凭证不存在回 404，存在但没配 Apple 密钥回 503 apns_unconfigured", async () => {
  const missing = await call(env, "POST", "/v1/push", { handle: "cph_nope", body: { kind: "finished", path: "/x" } });
  assert.equal(missing.status, 404);
  assertError(missing.body, "not_found");
  const { handle } = await register(env);
  const res = await call(env, "POST", "/v1/push", { handle, body: { kind: "finished", path: "/x" } });
  assert.equal(res.status, 503);
  assertError(res.body, "apns_unconfigured");
});
