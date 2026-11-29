# OpenClaw 工具结果带图样本

- 来源：逼真的合成样本。本机没有 `~/.openclaw/agents` 会话记录，也没有安装 OpenClaw 源码，无法取得真实记录。
- 依据：解析器 `parsers/openclaw.rs` 自己的测试和解析代码所用的行结构（session / message，`toolCall` 的 `id`，`toolResult` 的 `toolCallId`、`toolName`、`content`、`isError`）；图片块的写法 `{"type":"image","data":<base64>,"mimeType":"image/png"}` 取自同属 pi 体系的 pi 解析器注释和 `content_images`（`parsers/pi.rs:301`、`:1147`）。OpenClaw 的 `read` 读图片时是否真的写出这种块，没有本机证据，属推断。
- 脱敏：无真实数据；路径写 `/Users/user/demo`；图片为统一的 1x1 PNG。
- 用法：把 `base/` 复制到临时目录 T，`OpenClawParser::with_base_dir(T)`（T 即相当于 `~/.openclaw/agents`），`get_conversation("main/audit-openclaw-001")`。
- 会话 id：`main/audit-openclaw-001`（agent 目录 `main`）。
- 有图的工具调用：id `call_img_001`，工具名 `read`，记录里的 `content` 含一个 `image` 块。
- 无图的对照：id `call_txt_001`，只有文本。
- 解析器现状：`extract_tool_result_content` 只取 `type=text` 的块拼成 `output_preview`，`images` 写死 `Vec::new()`（`parsers/openclaw.rs:1080-1087`）。
- 预计现状：`call_img_001` 的 ToolResult `images` 个数 0，`call_txt_001` 为 0。
- 历史一列结论：未核实（样本里的图被解析器丢弃；但记录格式是按 pi 格式推断，真实记录未核实）
