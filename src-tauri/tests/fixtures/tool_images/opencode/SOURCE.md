# OpenCode 工具结果带图审计样本

- 来源：逼真的合成样本。依据：本机真实 `~/.local/share/opencode/opencode.db` 的 message/part 行形状（bash 工具与 message 行取自真实记录并脱敏）；本机无任何带图工具结果（part 中无 `image/`、`attachments`），所以图片部分按 OpenCode 的 ToolStateCompleted 类型（`state.attachments: FilePart[]`，read 工具读图片时输出 "Image read successfully" 并附 `type:"file"`、`mime`、`url:"data:image/...;base64,..."`）合成，未在本机真实记录中核实。
- 脱敏：路径改为 `/Users/user/demo`，id 改为中性 id，文本缩短；图片载荷为统一的 1x1 PNG。
- 存储：SQLite（`opencode.db`，旧版 session/message/part 三表）。不提交二进制库：`opencode.sql` 用 rusqlite `execute_batch` 执行，测试需在 base 目录下建 `opencode.db`（`base/opencode.db`）。构造：`OpenCodeParser::with_base_dir(<临时目录>)`（`parsers/opencode.rs:51`，读 `opencode.db`）。
- 会话 id：`audit-opencode-001`
- 有图工具调用：`call_audit_img`（工具 read，图在 `state.attachments[0].url` 的 data URL）；无图对照：`call_audit_txt`（bash，纯文本 "MARKER"）。
- 记录里该工具结果是否带图：是（合成，见上）。
- 解析器现状：`parsers/opencode.rs:710-716` 与 `:729-741` 构造 ToolResult，`images: Vec::new()` 写死；`state.attachments` 从未被读取（全文件无 `attachments` 的读取）。`"file"` 顶层 part 的图片走 `extract_opencode_file_image`（:1456），但工具 state 内的附件不经过它。
- 预计 `get_conversation` 后：`call_audit_img` 的 ToolResult.images 个数（现状）= 0；`call_audit_txt` = 0。
- 历史一列结论：未核实（样本里 `state.attachments` 的图被解析器丢弃；但该形状来自类型推断，本机真实记录没有带图工具结果）
