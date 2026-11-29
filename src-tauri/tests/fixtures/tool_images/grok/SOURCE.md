# Grok 工具结果图片样本

- 来源：真实记录脱敏。取自本机 `~/.grok/sessions/<编码后的 cwd>/<会话 id>/updates.jsonl` 中一次 `read_file` 读 PNG 的三条记录（`tool_call`、`tool_call_update` 起始、`tool_call_update` 完成）。本机共约 1331 条这类带图的完成更新，均为同一形状。负例（读文本文件）按同一工具的真实文本形状（`content[].content.type=text` 加 `rawOutput.type=ReadFile`）改写。
- 脱敏：图片 base64 全部换成 1x1 PNG（image/png）；路径改为 `/Users/user/demo`；会话 id 改为 `audit-grok-001`；其余字段（`_meta.totalTokens`、事件 id、时间戳等）删去，只留解析需要的字段；`summary.json` 为按解析器读取的字段重写。
- 目录：`base/` 即 `GrokParser::with_base_dir(T)` 里的 sessions 目录（里面直接是 `%2FUsers%2Fuser%2Fdemo/audit-grok-001/`）。
- 会话 id：`audit-grok-001`。
- 有图的工具调用：id `call-img-1`，工具 `read_file`。记录里完成更新同时带 `content[0].content = {type:"image",data,mimeType}` 和 `rawOutput.ImageContent = {data,mime_type}`，所以结果带图。
- 负例：`call-txt-1`（`read_file`，纯文本）。
- 解析器原状（#682 第 5 行前）：`parsers/grok.rs` 在 `tool_call` 里建占位 ToolResult，`images: Vec::new()`（约 997 行）；`tool_call_update` 经 `update_tool_output`（约 1495 行）只取 `content[].content.text`、`output_for_prompt`、MCP 文本，再由 `apply_tool_result`（约 1670 行）只回填 `output_preview`/`is_error`，不处理 `type:"image"`。另有 1076、1113、1138、1926 行也是写死空数组。结果：图片被丢弃。
- 第 5 行修复：`tool_call_update` 的 `content[]` 里 `image` / `resource` 项按 ACP `ToolCallContent` 解析，交给实时路径的 `extract_tool_call_images`（统一的 mime 白名单和单张上限）；有图的更新替换图片列表，没图的更新不清掉已有的图。
- 预计 `get_conversation` 后：`call-img-1` 的 ToolResult.images 为 1 个（image/png，output_preview 为 None），`call-txt-1` 为 0 个（output_preview 为 `1→hello notes`）。
- 历史一列结论：第 5 行前不能（记录有图，解析器丢弃）；第 5 行后能。
