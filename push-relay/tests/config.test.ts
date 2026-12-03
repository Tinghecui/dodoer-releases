// 配置全部来自环境变量（完成标准 2）
import assert from "node:assert/strict";
import { test } from "node:test";
import { loadConfig } from "../src/config.ts";

test("什么都不配：默认监听 127.0.0.1:8787，bundle 默认 ai.coteam.app，没有 Apple 密钥", () => {
  const c = loadConfig({});
  assert.deepEqual(c.listen, { host: "127.0.0.1", port: 8787 });
  assert.equal(c.bundle, "ai.coteam.app");
  assert.deepEqual(c.trustedProxies, []);
  assert.equal(c.apns, null);
  assert.equal(typeof c.dbPath, "string");
});

test("各个变量都认", () => {
  const c = loadConfig({
    PUSH_RELAY_LISTEN: "0.0.0.0:9000",
    PUSH_RELAY_DB: "/var/lib/push-relay/relay.db",
    PUSH_RELAY_TRUSTED_PROXIES: " 127.0.0.1, ::1 ,,10.0.0.2",
    APNS_KEY_FILE: "/etc/push-relay/key.p8",
    APNS_KEY_ID: "KEYID12345",
    APNS_TEAM_ID: "TEAMID1234",
    APNS_BUNDLE: "org.example.app",
  });
  assert.deepEqual(c.listen, { host: "0.0.0.0", port: 9000 });
  assert.equal(c.dbPath, "/var/lib/push-relay/relay.db");
  assert.deepEqual(c.trustedProxies, ["127.0.0.1", "::1", "10.0.0.2"]);
  assert.deepEqual(c.apns, { keyFile: "/etc/push-relay/key.p8", keyId: "KEYID12345", teamId: "TEAMID1234" });
  assert.equal(c.bundle, "org.example.app");
});

test("IPv6 监听地址用方括号", () => {
  assert.deepEqual(loadConfig({ PUSH_RELAY_LISTEN: "[::1]:8080" }).listen, { host: "::1", port: 8080 });
});

test("Apple 密钥只配了一部分：当作没配", () => {
  assert.equal(loadConfig({ APNS_KEY_FILE: "/k.p8", APNS_KEY_ID: "K" }).apns, null);
});

test("监听地址写错了直接报错", () => {
  assert.throws(() => loadConfig({ PUSH_RELAY_LISTEN: "nope" }));
  assert.throws(() => loadConfig({ PUSH_RELAY_LISTEN: "127.0.0.1:99999" }));
});
