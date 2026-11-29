# Kimi Code 工具结果图片夹具

- 来源：逼真的合成样本（本机无 `~/.kimi-code` 真实记录，无法脱敏真实样本）。
- 依据：`parsers/kimi_code.rs` 的记录形状（`wire.jsonl` 的 `context.append_loop_event` 的 `tool.call` / `tool.result`，行号约 561 附近）；图片部件采用同文件已处理的提示词 `image_url` 形状（约 785、867 行，`{"type":"image_url","imageUrl":{"url":"data:<mime>;base64,..."}}`）。**工具结果里图片确切写成这种部件数组，是推断，未经真实记录证实。**
- 脱敏：不适用（合成）；图片为 1x1 PNG；路径用 `/Users/user/demo`。
- 使用：把 `base/` 复制到临时目录 T；`KimiCodeParser::with_base_dir(T/sessions)`；`session_index.jsonl` 在 `T/` 下（`sessions/` 的同级）；`get_conversation("audit-kimi-001")`。
- 会话 id：`audit-kimi-001`。
- 有图的工具调用：`ReadMediaFile_0`（工具 `ReadMediaFile`），`result.output` 为部件数组：text + image_url(data URL) + text。
- 无图负例：`Bash_1`（工具 `Bash`），`result.output` 为字符串 `hi`。
- 解析器现状：`kimi_code.rs:561-572` 构造 ToolResult，`images: Vec::new()` 写死（注释说明需真实样本）；`output_preview` 取自 `tool_result_preview`（938-947 行），非字符串的 output 整体 `serde_json::to_string`，因此 base64 会原样进入预览文本。
- 预计现状 `get_conversation` 后：`ReadMediaFile_0` 的 images 个数 = 0（且预览带 data URL 全文）；`Bash_1` = 0。
- 历史一列结论：未核实（格式是推断；解析器现状 images 恒为空，且整段 data URL 会以文本落进 output_preview）
