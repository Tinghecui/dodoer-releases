# ACP native 工具结果带图样本

- 来源：逼真的合成样本。本机真实的 dodoer ACP 转录（`~/Library/Application Support/app.codeg/acp-transcripts/<registry-id>/<会话>.jsonl`）只有一个自定义智能体的几份，工具结果全是 `content` 里的 text 块，没有任何图片、`resource`、`resource_link`，所以没有真实带图记录。
- 依据：信封形状取自这些真实转录（首行 `header`，之后 `{"t","k","p"}` 行；`k` 为 `prompt` / `update` / `turn_end`；工具结果走 `tool_call_update.content[]`，每项 `{"type":"content","content":{…ACP ContentBlock…}}`）。三种带图块按 ACP 内容块的标准形状手写：`image`（`data` + `mimeType`）、`resource`（`resource.uri` / `mimeType` / `blob`）、`resource_link`（`uri` / `name` / `mimeType`）。解析规则见 `parsers/acp_native.rs:967` 与 `acp/connection.rs` 的 `extract_tool_call_images`。
- 脱敏：无真实数据；路径用 `/Users/user/demo`；图片数据为 1x1 PNG。
- 会话 id：`audit-acp-001`。自定义智能体 id：`audit-acp`（转录目录名即注册 id）。
- 构造器：`AcpNativeParser::new_in(AgentType::custom("audit-acp").unwrap(), T)`，T 为 `base/` 复制出的临时目录（`base/audit-acp/audit-acp-001.jsonl`，即 `<root>/<注册 id>/<会话 id>.jsonl`）；`get_conversation("audit-acp-001")`。
- 工具调用（`ToolResult.tool_use_id` 等于 `toolCallId`）：
  - `call_audit_img`，工具 `screenshot`：结果是 ACP `image` 内容块。
  - `call_audit_res`，工具 `read_resource`：结果是内嵌 `resource`，mime 为 image/png 的 `blob`。
  - `call_audit_link`，工具 `link_resource`：结果是指向图片的 `resource_link`。
  - `call_audit_txt`，工具 `bash`：结果是纯文本（负例）。
- 解析器现状：`parsers/acp_native.rs:967` 用 `extract_tool_call_images(content)` 取图，该函数（`acp/connection.rs` 约 18386 行）只认 `ToolCallContent::Content` 里的 `ContentBlock::Image`，`resource` 和 `resource_link` 都被忽略。`acp_native.rs:1010` 规定没有文本、没有图、也不是失败的调用不生成 ToolResult。
- 预计 `get_conversation` 后（现状）：
  - `call_audit_img`：ToolResult 的 images = 1（image/png）；
  - `call_audit_res`：images = 0，且因为没有文本输出，整条调用没有 ToolResult 块，只有 ToolUse；
  - `call_audit_link`：同上，没有 ToolResult 块；
  - `call_audit_txt`：ToolResult 的 images = 0，输出文本为 `shot.png\nnotes.txt\n`。
- 历史一列结论：部分（只有 ACP `image` 内容块能还原；转录里在盘的 `resource` blob 和 `resource_link` 在解析端被丢弃）
- #682 第 2 行之后：`extract_tool_call_images` 也认 mime 为图片的内嵌 `resource` blob，并经统一的图片判断（`models/message.rs` 的 `admit_tool_image`：png、jpeg、gif、webp，单张 8 MiB）。`call_audit_res` 变成 ToolResult images = 1。`resource_link` 不带图片数据，只有实时路径会在工作目录内读本地 `file:` 链接；历史解析不读盘，`call_audit_link` 仍没有 ToolResult。
