// 凭证的登记 / 更新 / 删除（完成标准 4、5、6）
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { after, beforeEach, test } from "node:test";
import { BUNDLE, call, register, start, TOKEN_A, TOKEN_B, type Env } from "./helpers.ts";

let env: Env | undefined;
beforeEach(async () => {
  await env?.close();
  env = await start();
});
after(() => env?.close());
const e = () => env as Env;

function rows(): any[] {
  const db = new DatabaseSync(e().dbPath, { readOnly: true });
  try {
    return db.prepare("SELECT * FROM handles").all();
  } finally {
    db.close();
  }
}

test("登记成功：id 是 16 位十六进制，handle 是 cph_ 加 32 字节的 base64url", async () => {
  const res = await call(e(), "POST", "/v1/handles", { body: { apnsToken: TOKEN_A, env: "sandbox", bundle: BUNDLE } });
  assert.equal(res.status, 200);
  assert.match(res.body.id, /^[0-9a-f]{16}$/);
  assert.match(res.body.handle, /^cph_[A-Za-z0-9_-]{43}$/);
  assert.equal(Buffer.from(res.body.handle.slice(4), "base64url").length, 32);
  const [row] = rows();
  assert.equal(row.id, res.body.id);
  assert.equal(row.apns_token, TOKEN_A);
  assert.equal(row.env, "sandbox");
  // 两次登记的编号和凭证都不一样
  const again = await register(e());
  assert.notEqual(again.id, res.body.id);
  assert.notEqual(again.handle, res.body.handle);
});

test("数据库里只有 handle 的 SHA-256，找不到明文", async () => {
  const { handle } = await register(e());
  const [row] = rows();
  assert.equal(row.handle_hash, createHash("sha256").update(handle).digest("hex"));
  for (const value of Object.values(row)) assert.notEqual(value, handle);
  // 整个数据库文件（连同 WAL）里都搜不到明文
  const files = [e().dbPath, `${e().dbPath}-wal`];
  for (const f of files) {
    let data: Buffer;
    try {
      data = readFileSync(f);
    } catch {
      continue;
    }
    assert.equal(data.includes(Buffer.from(handle)), false, f);
    assert.equal(data.includes(Buffer.from(handle.slice(4))), false, f);
  }
});

test("登记的参数不合规回 400 invalid_request", async () => {
  const bad = [
    { apnsToken: "a".repeat(63), env: "production", bundle: BUNDLE },
    { apnsToken: "a".repeat(201), env: "production", bundle: BUNDLE },
    { apnsToken: "g".repeat(64), env: "production", bundle: BUNDLE },
    { apnsToken: TOKEN_A, env: "staging", bundle: BUNDLE },
    { apnsToken: TOKEN_A, env: "production", bundle: "org.example.other" },
    { apnsToken: TOKEN_A, env: "production" },
    { env: "production", bundle: BUNDLE },
    { apnsToken: 123, env: "production", bundle: BUNDLE },
  ];
  for (const body of bad) {
    const res = await call(e(), "POST", "/v1/handles", { body });
    assert.equal(res.status, 400, JSON.stringify(body));
    assert.equal(res.body.error.code, "invalid_request");
  }
  // 200 位正好可以
  const ok = await call(e(), "POST", "/v1/handles", { body: { apnsToken: "c".repeat(200), env: "production", bundle: BUNDLE } });
  assert.equal(ok.status, 200);
});

test("PUT：凭证和编号对得上才更新这一张", async () => {
  const a = await register(e());
  const b = await register(e());
  const res = await call(e(), "PUT", `/v1/handles/${a.id}`, { handle: a.handle, body: { apnsToken: TOKEN_B, env: "sandbox" } });
  assert.equal(res.status, 200);
  assert.deepEqual(res.body, { ok: true });
  const byId = Object.fromEntries(rows().map((r) => [r.id, r]));
  assert.equal(byId[a.id].apns_token, TOKEN_B);
  assert.equal(byId[a.id].env, "sandbox");
  assert.equal(byId[b.id].apns_token, TOKEN_A);
  assert.equal(byId[b.id].env, "production");
});

test("PUT：凭证不存在、和编号对不上、没带凭证，一律 404 not_found，回的内容完全一样", async () => {
  const a = await register(e());
  const b = await register(e());
  const body = { apnsToken: TOKEN_B, env: "sandbox" };
  const wrongPair = await call(e(), "PUT", `/v1/handles/${a.id}`, { handle: b.handle, body });
  const noSuchHandle = await call(e(), "PUT", `/v1/handles/${a.id}`, { handle: "cph_nope", body });
  const noSuchId = await call(e(), "PUT", "/v1/handles/0123456789abcdef", { handle: a.handle, body });
  const noAuth = await call(e(), "PUT", `/v1/handles/${a.id}`, { body });
  for (const res of [wrongPair, noSuchHandle, noSuchId, noAuth]) {
    assert.equal(res.status, 404);
    assert.deepEqual(res.body, wrongPair.body);
    assert.equal(res.body.error.code, "not_found");
  }
  // 两张都没被改
  for (const r of rows()) assert.equal(r.apns_token, TOKEN_A);
});

test("PUT、DELETE：编号里带坏的百分号编码也回 404 not_found，不是 500", async () => {
  const a = await register(e());
  for (const method of ["PUT", "DELETE"]) {
    const res = await call(e(), method, "/v1/handles/%E0", { handle: a.handle, body: { apnsToken: TOKEN_B, env: "sandbox" } });
    assert.equal(res.status, 404);
    assert.equal(res.body.error.code, "not_found");
  }
  assert.equal(rows().length, 1);
});

test("PUT：参数不合规回 400", async () => {
  const a = await register(e());
  const res = await call(e(), "PUT", `/v1/handles/${a.id}`, { handle: a.handle, body: { apnsToken: "zz", env: "sandbox" } });
  assert.equal(res.status, 400);
  assert.equal(res.body.error.code, "invalid_request");
});

test("DELETE：删掉这一张，之后拿这张凭证调任何接口都是 404", async () => {
  const a = await register(e());
  const b = await register(e());
  const wrong = await call(e(), "DELETE", `/v1/handles/${a.id}`, { handle: b.handle });
  assert.equal(wrong.status, 404);
  assert.equal(rows().length, 2);

  const res = await call(e(), "DELETE", `/v1/handles/${a.id}`, { handle: a.handle });
  assert.equal(res.status, 200);
  assert.deepEqual(res.body, { ok: true });
  assert.deepEqual(rows().map((r) => r.id), [b.id]);

  const put = await call(e(), "PUT", `/v1/handles/${a.id}`, { handle: a.handle, body: { apnsToken: TOKEN_B, env: "sandbox" } });
  const del = await call(e(), "DELETE", `/v1/handles/${a.id}`, { handle: a.handle });
  const push = await call(e(), "POST", "/v1/push", { handle: a.handle, body: { kind: "finished", path: "/x" } });
  for (const r of [put, del, push]) {
    assert.equal(r.status, 404);
    assert.equal(r.body.error.code, "not_found");
  }
});
