# DeepSeek 工具结果带图样本

- 来源：逼真的合成样本。本机没有 `~/.deepseek`，也没有 `~/.dsh`，无真实记录。
- 依据：日志外形（`session` 头 version 4、`tool/result` 的 `role:"tool"` 消息、`toolCallId`、`content[]`）取自 `parsers/deepseek.rs` 的 v4 测试（约 1870-1905 行）；图片 part 取自同文件用户提示的写法 `{"type":"image","attachment":{attachmentId:"sha256:<hex>",mediaType,bytes,width,height,name}}`（`user_image_blocks`，约 719 行），像素放在内容寻址的附件库 `attachments/v1/objects/<前两位>/<sha256>`（测试约 2841 行同样暂存 1x1 PNG）。把这种 image part 放进工具结果 `content[]` 是推断，未见真实记录证实。
- 本机已装的 `deepseek-acp` 源码（`presentation/tool-call.ts`）实时路径的 ACP `tool_call` content 只有 text / diff / terminal，没有 image 或 resource（实时路径不发工具图）。
- 脱敏/替换：图片是 1x1 PNG，sha256 = `497790947d4666760ce38f3c00e852c71fdb66cae849bae8e9ede352719e1581`；路径统一为 `/Users/user/demo`。
- 目录：`base/--Users-user-demo--/audit-deepseek-001/session.jsonl`（明文，generation 0 名称）与 `base/attachments/v1/objects/49/<sha256>`。用 `DeepSeekParser::with_base_dir(<T>)`（附件根自动为 `<T>/attachments/v1`）。
- 会话 id：`audit-deepseek-001`
- 有图的工具调用：id `call_img_1`，工具名 `read`（content = text + image part）。反例：`call_txt_1`，工具名 `read`，纯文本 `plain notes`。
- 解析器现状：`tool/result` 只用 `collect_text_parts` 取文本，构造 `ToolResult { images: Vec::new(), .. }`（`parsers/deepseek.rs:1170-1177`）；image part 被忽略。用户提示的图才走 `attachment_image_block`。
- 预计 `get_conversation` 后：`call_img_1` 的 ToolResult.images = 0（预览为 `Image shot.png (1x1)`）；`call_txt_1` = 0。
- 历史一列结论：未核实（格式是推断；解析器现状不读工具图）
