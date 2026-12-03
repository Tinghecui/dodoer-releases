#!/usr/bin/env node
// 中转站的入口：node src/main.ts。配置全部来自环境变量（src/config.ts、README.md）
import { createPrivateKey, type KeyObject } from "node:crypto";
import { readFileSync } from "node:fs";
import { createApnsClient, JwtSigner, type ApnsClient } from "./apns.ts";
import { loadConfig } from "./config.ts";
import { createRelay } from "./server.ts";

const config = loadConfig(process.env);

// 配了 Apple 密钥就读进来；配了但读不出来、不是合法的 .p8，直接退出，免得带着坏配置跑起来以后每条通知都发不出去
let apns: ApnsClient | null = null;
if (config.apns) {
  let key: KeyObject;
  try {
    key = createPrivateKey(readFileSync(config.apns.keyFile));
  } catch (err) {
    console.error(`push-relay：读不了 Apple 推送密钥 ${config.apns.keyFile}：${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  }
  apns = createApnsClient({ signer: new JwtSigner({ key, keyId: config.apns.keyId, teamId: config.apns.teamId }), topic: config.bundle });
} else {
  console.error("push-relay：没有配置 Apple 推送密钥（APNS_KEY_FILE、APNS_KEY_ID、APNS_TEAM_ID），POST /v1/push 会回 503");
}

const relay = createRelay({ dbPath: config.dbPath, bundle: config.bundle, trustedProxies: config.trustedProxies, apns });

relay.server.listen(config.listen.port, config.listen.host, () => {
  console.error(`push-relay：监听 ${config.listen.host}:${config.listen.port}，数据库 ${config.dbPath}`);
});
relay.startCleanup();

let stopping = false;
function stop(): void {
  if (stopping) return;
  stopping = true;
  relay.close().then(
    () => process.exit(0),
    (err: unknown) => {
      console.error(`push-relay：停机出错：${err instanceof Error ? err.message : String(err)}`);
      process.exit(1);
    }
  );
}
process.on("SIGTERM", stop);
process.on("SIGINT", stop);
