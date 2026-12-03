// POST /v1/push 的请求怎么校验、发给 Apple 的内容怎么拼。
// 服务器只能给种类、标题、路径（和分组、密文），正文一律是这里的固定句子，第一版只有中文
export type PushKind = "finished" | "awaiting" | "errored";

export type PushRequest = {
  kind: PushKind;
  title?: string;
  toolKind?: string;
  path: string;
  group?: string;
  enc?: string;
};

export const MAX_TITLE = 120;
export const MAX_PATH = 512;
export const MAX_GROUP = 64;
export const MAX_ENC = 3000;

const DEFAULT_TITLE = "CoTeam";
const DEFAULT_BODY = "有会话停下来了";

const KIND_BODY: Record<PushKind, string> = {
  finished: "跑完了",
  errored: "出错停下了",
  awaiting: "在等你",
};

// 用 Map 查，免得 constructor、__proto__ 这类原型上的键查出函数源码之类塞进正文
const TOOL_KIND: ReadonlyMap<string, string> = new Map([
  ["execute", "运行命令"],
  ["edit", "改文件"],
  ["delete", "删文件"],
  ["move", "移动文件"],
  ["read", "读文件"],
  ["search", "搜索"],
  ["fetch", "访问网络"],
]);

// 长度按字（码点）算，不按 UTF-16 单元
function chars(s: string): number {
  return Array.from(s).length;
}

// 可选的字符串字段：没带、null、空串都当没有；带了但不是字符串算不合规
function optional(body: Record<string, unknown>, key: string): string | undefined | null {
  const v = body[key];
  if (v === undefined || v === null || v === "") return undefined;
  return typeof v === "string" ? v : null;
}

// 合规回请求，不合规回一句中文说明
export function parsePush(body: Record<string, unknown>): PushRequest | string {
  const kind = body.kind;
  if (kind !== "finished" && kind !== "awaiting" && kind !== "errored") return "kind 只能是 finished、awaiting、errored";
  const path = body.path;
  if (typeof path !== "string" || !path.startsWith("/") || path.startsWith("//") || chars(path) > MAX_PATH) {
    return `path 要以 / 开头、不能以 // 开头、最长 ${MAX_PATH} 个字符`;
  }
  const title = optional(body, "title");
  if (title === null) return "title 要是字符串";
  const toolKind = optional(body, "toolKind");
  if (toolKind === null) return "toolKind 要是字符串";
  const group = optional(body, "group");
  if (group === null || (group !== undefined && chars(group) > MAX_GROUP)) return `group 要是字符串，最长 ${MAX_GROUP} 个字符`;
  const enc = optional(body, "enc");
  if (enc === null || (enc !== undefined && chars(enc) > MAX_ENC)) return `enc 要是字符串，最长 ${MAX_ENC} 个字符`;
  const req: PushRequest = { kind, path };
  // 标题超了截断，不算不合规
  if (title !== undefined) req.title = chars(title) > MAX_TITLE ? Array.from(title).slice(0, MAX_TITLE).join("") : title;
  if (toolKind !== undefined) req.toolKind = toolKind;
  if (group !== undefined) req.group = group;
  if (enc !== undefined) req.enc = enc;
  return req;
}

function kindBody(req: PushRequest): string {
  if (req.kind === "awaiting" && req.toolKind) return `在等你批权限：${TOOL_KIND.get(req.toolKind) ?? "使用工具"}`;
  return KIND_BODY[req.kind];
}

// 拼发给 Apple 的内容。cid 是这张凭证的公开编号，手机靠它认出是哪台服务器
// 带 enc（第二步的密文）时：不带标题和路径，由手机上的通知扩展解开再显示；中转站自己不做任何加解密
export function buildPayload(req: PushRequest, cid: string): Record<string, unknown> {
  const plain = req.enc === undefined && req.title !== undefined;
  const aps: Record<string, unknown> = {
    alert: plain ? { title: req.title, body: kindBody(req) } : { title: DEFAULT_TITLE, body: DEFAULT_BODY },
    sound: "default",
  };
  if (req.group !== undefined) aps["thread-id"] = req.group;
  if (req.enc !== undefined) {
    aps["mutable-content"] = 1;
    return { aps, cid, enc: req.enc };
  }
  return { aps, cid, path: req.path };
}
