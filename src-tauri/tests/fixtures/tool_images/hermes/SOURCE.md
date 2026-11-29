# Hermes 工具结果带图样本

- 来源：逼真的合成样本。本机 `~/.hermes` 只有 `skills/`，没有 `state.db`，无真实记录。
- 依据：表结构取自 `tests/parsers_snapshot.rs` 的 Hermes 夹具（`sessions` / `messages`）；多模态 `content` 的编码取自 `parsers/hermes.rs` 注释与 `decode_hermes_content`（NUL + `json:` 前缀，后接 JSON parts 数组，图片为 `{"type":"image_url","image_url":{"url":"data:image/png;base64,..."}}`，约 680 行用户分支已按此读图）。把同样的编码放进 `role="tool"` 行是推断，Hermes 是否真这样写工具结果未见真实记录证实。
- 脱敏/替换：图片数据换成 1x1 PNG；路径统一为 `/Users/user/demo`；无账号信息。
- SQLite：不提交二进制库，提交 `state.sql`（建表 + INSERT，可用 `execute_batch` 运行）。测试须在 `<T>/state.db`创建库后，用 `HermesParser::with_base_dir(<T>)`。带图那行的 content 用 `char(0) || 'json:' || '...'` 写入 NUL 字节（已用 sqlite3 核对：字节为 `00 6A 73 6F 6E 3A 5B...`，注意 SQL 的 `length()` 遇 NUL 会截断，要看字节请先 CAST 为 BLOB）。
- 会话 id：`audit-hermes-001`
- 有图的工具调用：id `call_img_1`，工具名 `browser_screenshot`（tool 行 content 含文本 + `image_url` data URL）。反例：`call_txt_1`，工具名 `read_file`，content 为纯文本 `plain notes`。
- 解析器现状：tool 行构造 `ToolResult { images: Vec::new(), output_preview: content_to_text(..) }`（`parsers/hermes.rs:322-331`）；`content_to_text` 把图片替换成字面 `[image]` 文本，像素丢弃。
- 预计 `get_conversation` 后：`call_img_1` 的 ToolResult.images = 0（预览为 `screenshot captured\n[image]`）；`call_txt_1` = 0。
- 历史一列结论：未核实（样本里工具结果的图被降成 `[image]` 文本；但 Hermes 工具行是否真存图是推断）
