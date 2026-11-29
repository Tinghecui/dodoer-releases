# Cursor 工具结果带图审计样本

- 来源：逼真的合成样本（本机没有 Cursor 聊天库：`~/.cursor` 下只有 `projects/`，也没装 cursor-agent，没有可读的真实记录或官方源码）。依据：解析器自己记录的 protobuf 布局（`parsers/cursor.rs` 文档注释与 `build_fixture` 测试夹具：turn/step/tool_call 结构、MCP 调用字段 15、成功结果 `result.1.1[]` 的文本项 `{1:{1:text}}`）。**图片项的形状是推测**：按 Cursor 的 `McpToolResultContentItem` oneof（text=1，image=2，`McpImageContent{1:data bytes, 2:mime_type}`）写成 `item{2:{1:png字节,2:"image/png"}}`，未经真实记录或 CLI 包核实。
- 存储：SQLite blob 库。不提交二进制库：`store.sql`（blobs/meta 两表 + INSERT，`X'..'` 十六进制）用 rusqlite `execute_batch` 执行；测试需在 `base/chats/d41d8cd98f00b204e9800998ecf8427e/audit-cursor-001/store.db` 建库。构造：`CursorParser::with_base_dir(<临时目录>/chats)`（`parsers/cursor.rs:125`）。
- 会话 id：`audit-cursor-001`（meta `agentId`，目录名）
- 有图工具调用：`tc-mcp-img`（MCP 工具名 `demo-mcp__screenshot`）；无图对照：`tc-mcp-txt`（`demo-mcp__get_title`，文本 "Demo Page"）。
- 记录里该工具结果是否带图：未核实（见上，推测会带 image 项）。
- 解析器现状：`parsers/cursor.rs:1738-1760` 的 MCP 结果只遍历 `success` 的 field 1 里的文本项（`first_message(item,1)`），非文本项被忽略；`decode_tool_call` 构造 ToolResult 时 `images: Vec::new()`（:1515-1523）。用户消息图片另有 `decode_user_images`（:886），不涉及工具结果。
- 预计 `get_conversation` 后：`tc-mcp-img` 的 ToolResult.images = 0，output_preview = None（无文本项）；`tc-mcp-txt` images = 0，output_preview = "Demo Page"。
- 历史一列结论：未核实（缺真实记录；解析器确定不处理非文本项）
