# Codex 工具结果带图样本

- 来源：真实记录脱敏 + 少量手写补全。结构取自本机 `~/.codex/sessions/YYYY/MM/DD/rollout-*.jsonl` 里的三类真实记录：
  1. MCP 工具 `mcp__cua_repl` / `js` 截屏：`response_item.function_call`（带 `namespace`）、`event_msg.item_completed` 的 `McpToolCall`、`response_item.function_call_output`（`output` 数组含 `input_text` 与 `input_image`，`image_url` 为 data URL）。
  2. `view_image`：`function_call` + `item_completed.ImageView` + `function_call_output`（`output` 数组只有一个 `input_image`）。
  3. `exec_command` 文本结果（负例，字符串输出）。
- 手写部分：文本负例按真实信封手写；`McpToolCall` 的 `result` 取真实的“超过 64 KiB 后的替身”形状（只有一个 text 块，内容是被截断的结果 JSON，含 `…N chars truncated…`），文本缩短为几十个字符。
- 脱敏：图片数据全部换成 1x1 PNG（data URL 的 mime 也改为 image/png，真实记录为 jpeg）；路径改为 `/Users/user/demo`；会话、调用 id 改为中性值；去掉 base_instructions、git、token 统计等无关记录；文本改成短句。
- 会话 id：`audit-codex-001`（`session_meta.payload.id`，文件名 `rollout-2026-11-17T14-00-00-audit-codex-001.jsonl`）。
- 构造器：`CodexParser::with_base_dir(T)`，T 为 `base/` 复制出的临时目录（`base/` 本身就是 sessions 根，下面是 `2026/11/17/`）；`get_conversation("audit-codex-001")`。
- 工具调用：
  - `call_audit_mcp_img`，MCP 工具（`mcp__cua_repl` 命名空间的 `js`）。记录里结果带图：是（`function_call_output` 的 `input_image`）；`item_completed.McpToolCall` 里只有 64 KiB 替身文本，已没有图。
  - `call_audit_view_image`，`view_image`。记录里结果带图：是（`input_image`），但解析器按设计不取（现场 ACP 里它只是路径链接）。
  - `call_audit_text`，`exec_command`，纯文本，无图（负例）。
- 解析器现状（`parsers/codex.rs`）：直接 MCP 调用在 `4906-4913` 登记 `mcp_call_ids`；`function_call_output` 分支在 `5353-5372` 只对 `mcp_call_ids` 里的调用，从 `input_image` data URL 取图（`parse_input_image_data_uri`，`6788`）。`item_completed.McpToolCall` 只在代码模式脚本（`exec`）里用到，图取自 `mcp_result_images`（`1994`、`2289`）。其他位置 `images: Vec::new()`（`1818`、`4245`、`5133`、`5161`、`5238`、`6627`）。`view_image` 不取图有专门测试（`16028`）。
- 预计 `get_conversation` 后各 ToolResult 的 images 个数（现状）：`call_audit_mcp_img` = 1（image/png）；`call_audit_view_image` = 0；`call_audit_text` = 0。
- 超过 64 KiB 的替身案例：真实记录里有（`cua_repl` `js` 截屏的 `item_completed.McpToolCall.result` 只剩一个被截断的 text 块）。同一调用的 `function_call_output` 仍带完整 `input_image`，所以经 `function_call_output` 路径图没有丢。
- 历史一列结论：部分（MCP 图能；`view_image` 图按设计不取；代码模式脚本里的 MCP 图只取 `item_completed`，超 64 KiB 后拿不到）
