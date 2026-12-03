// 连 Apple 的部分：JWT（ES256、64 字节原始签名、50 分钟换一次）和 HTTP/2 客户端（完成标准 8）
// 不连外网：HTTP/2 用本机起的明文 h2 服务顶替 Apple，密钥是测试里现生成的 P-256
import assert from "node:assert/strict";
import { generateKeyPairSync, verify } from "node:crypto";
import { createServer, type Http2Server, type IncomingHttpHeaders, type ServerHttp2Session, type ServerHttp2Stream } from "node:http2";
import type { AddressInfo } from "node:net";
import { test } from "node:test";
import { APNS_ORIGINS, createApnsClient, JWT_TTL_MS, JwtSigner } from "../src/apns.ts";

const MIN = 60_000;

function keys() {
  return generateKeyPairSync("ec", { namedCurve: "P-256" });
}

function decode(part: string): any {
  return JSON.parse(Buffer.from(part, "base64url").toString("utf8"));
}

test("JWT：ES256，头带 alg、kid，载荷带 iss、iat；签名是 64 字节原始格式，用公钥验得过", () => {
  const { privateKey, publicKey } = keys();
  const t = Date.UTC(2026, 0, 1, 8, 0, 0);
  const signer = new JwtSigner({ key: privateKey, keyId: "KEYID12345", teamId: "TEAMID1234", now: () => t });
  const jwt = signer.token();
  const [h, p, s] = jwt.split(".");
  assert.deepEqual(decode(h), { alg: "ES256", kid: "KEYID12345" });
  assert.deepEqual(decode(p), { iss: "TEAMID1234", iat: t / 1000 });
  const sig = Buffer.from(s, "base64url");
  assert.equal(sig.length, 64);
  assert.equal(verify("sha256", Buffer.from(`${h}.${p}`), { key: publicKey, dsaEncoding: "ieee-p1363" }, sig), true);
});

test("JWT：50 分钟内复用同一个，过了就换", () => {
  const { privateKey } = keys();
  let now = Date.UTC(2026, 0, 1);
  const signer = new JwtSigner({ key: privateKey, keyId: "K", teamId: "T", now: () => now });
  assert.equal(JWT_TTL_MS, 50 * MIN);
  const first = signer.token();
  now += 49 * MIN;
  assert.equal(signer.token(), first);
  now += MIN;
  const second = signer.token();
  assert.notEqual(second, first);
  assert.equal(decode(second.split(".")[1]).iat, now / 1000);
  // 被 Apple 说过期了也能手动换
  signer.reset();
  now += 1000;
  assert.notEqual(signer.token(), second);
});

test("主机按 env 选：正式 api.push.apple.com，沙盒 api.sandbox.push.apple.com", () => {
  assert.equal(APNS_ORIGINS.production, "https://api.push.apple.com");
  assert.equal(APNS_ORIGINS.sandbox, "https://api.sandbox.push.apple.com");
});

type Seen = { headers: IncomingHttpHeaders; body: string };

// 顶替 Apple 的本机 h2 服务；respond 决定怎么回，返回 null 表示一直不回
async function fakeApple(respond: (seen: Seen) => { status: number; body?: unknown } | null = () => ({ status: 200 })) {
  const seen: Seen[] = [];
  const sessions: ServerHttp2Session[] = [];
  const server: Http2Server = createServer();
  server.on("session", (s) => sessions.push(s));
  server.on("stream", (stream: ServerHttp2Stream, headers: IncomingHttpHeaders) => {
    let body = "";
    stream.setEncoding("utf8");
    stream.on("data", (c: string) => (body += c));
    stream.on("end", () => {
      const s = { headers, body };
      seen.push(s);
      const r = respond(s);
      if (!r) return;
      stream.respond({ ":status": r.status, "apns-id": "00000000-0000-0000-0000-000000000000" });
      stream.end(r.body === undefined ? "" : JSON.stringify(r.body));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return {
    origin,
    seen,
    sessions,
    async close() {
      for (const s of sessions) s.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

test("HTTP/2 发送：路径、头、载荷；env 选主机；连接复用", async () => {
  const prod = await fakeApple();
  const sandbox = await fakeApple();
  const { privateKey } = keys();
  const now = Date.UTC(2026, 0, 1, 8, 0, 0);
  const signer = new JwtSigner({ key: privateKey, keyId: "K", teamId: "T", now: () => now });
  const client = createApnsClient({ signer, topic: "ai.example.testapp", now: () => now, origins: { production: prod.origin, sandbox: sandbox.origin } });
  try {
    const token = "ab".repeat(32);
    const payload = { aps: { alert: { title: "t", body: "跑完了" }, sound: "default" }, cid: "c", path: "/x" };
    assert.deepEqual(await client.send({ token, env: "production", payload }), { status: 200 });
    assert.deepEqual(await client.send({ token, env: "production", payload }), { status: 200 });
    assert.equal(prod.seen.length, 2);
    // 同一个主机只开一条连接
    assert.equal(prod.sessions.length, 1);
    const h = prod.seen[0].headers;
    assert.equal(h[":method"], "POST");
    assert.equal(h[":path"], `/3/device/${token}`);
    assert.equal(h["apns-topic"], "ai.example.testapp");
    assert.equal(h["apns-push-type"], "alert");
    assert.equal(h["apns-priority"], "10");
    assert.equal(h["apns-expiration"], String(now / 1000 + 3600));
    assert.equal(h.authorization, `bearer ${signer.token()}`);
    assert.deepEqual(JSON.parse(prod.seen[0].body), payload);

    assert.deepEqual(await client.send({ token, env: "sandbox", payload }), { status: 200 });
    assert.equal(sandbox.seen.length, 1);
    assert.equal(prod.seen.length, 2);
  } finally {
    client.close();
    await prod.close();
    await sandbox.close();
  }
});

test("HTTP/2 发送：带回 Apple 给的状态码和原因", async () => {
  const apple = await fakeApple(() => ({ status: 400, body: { reason: "BadDeviceToken" } }));
  const { privateKey } = keys();
  const signer = new JwtSigner({ key: privateKey, keyId: "K", teamId: "T" });
  const client = createApnsClient({ signer, topic: "x", origins: { production: apple.origin, sandbox: apple.origin } });
  try {
    assert.deepEqual(await client.send({ token: "ab".repeat(32), env: "production", payload: {} }), { status: 400, reason: "BadDeviceToken" });
  } finally {
    client.close();
    await apple.close();
  }
});

test("HTTP/2 发送：Apple 说 JWT 过期了就换一个新的（下一次用新的）", async () => {
  let first = true;
  const apple = await fakeApple(() => {
    if (!first) return { status: 200 };
    first = false;
    return { status: 403, body: { reason: "ExpiredProviderToken" } };
  });
  const { privateKey } = keys();
  let now = Date.UTC(2026, 0, 1);
  const signer = new JwtSigner({ key: privateKey, keyId: "K", teamId: "T", now: () => now });
  const client = createApnsClient({ signer, topic: "x", now: () => now, origins: { production: apple.origin, sandbox: apple.origin } });
  try {
    assert.deepEqual(await client.send({ token: "ab".repeat(32), env: "production", payload: {} }), { status: 403, reason: "ExpiredProviderToken" });
    now += 1000;
    assert.deepEqual(await client.send({ token: "ab".repeat(32), env: "production", payload: {} }), { status: 200 });
    assert.notEqual(apple.seen[0].headers.authorization, apple.seen[1].headers.authorization);
  } finally {
    client.close();
    await apple.close();
  }
});

test("HTTP/2 发送：Apple 发了 GOAWAY 以后，下一次重新连", async () => {
  const apple = await fakeApple();
  const { privateKey } = keys();
  const signer = new JwtSigner({ key: privateKey, keyId: "K", teamId: "T" });
  const client = createApnsClient({ signer, topic: "x", origins: { production: apple.origin, sandbox: apple.origin } });
  try {
    const msg = { token: "ab".repeat(32), env: "production" as const, payload: {} };
    assert.equal((await client.send(msg)).status, 200);
    assert.equal(apple.sessions.length, 1);
    apple.sessions[0].goaway();
    await new Promise((r) => setTimeout(r, 50));
    assert.equal((await client.send(msg)).status, 200);
    assert.equal(apple.sessions.length, 2);
  } finally {
    client.close();
    await apple.close();
  }
});

test("HTTP/2 发送：Apple 一直不回，到了超时就报错（不挂住）", async () => {
  const apple = await fakeApple(() => null);
  const { privateKey } = keys();
  const signer = new JwtSigner({ key: privateKey, keyId: "K", teamId: "T" });
  const client = createApnsClient({ signer, topic: "x", timeoutMs: 200, origins: { production: apple.origin, sandbox: apple.origin } });
  try {
    await assert.rejects(client.send({ token: "ab".repeat(32), env: "production", payload: {} }));
  } finally {
    client.close();
    await apple.close();
  }
});
