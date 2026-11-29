# Qoder 工具结果图片夹具

- 来源：逼真的合成样本（本机 `~/.qoder` 只有 `skills/`，没有会话记录）。
- 依据：Qoder 的记录为 Claude Code 同款 Anthropic 形式（`parsers/qoder.rs` 头部注释，说明与 `parsers::claude` 共用提取器）；记录行字段沿用 qoder.rs 测试常量（约 1780-1790 行，"captured verbatim from a real qoder 1.1.23 session"）；工具结果里的图片用 Anthropic `tool_result.content[]` 的 `{"type":"image","source":{"type":"base64","media_type","data"}}`，即 `claude.rs` `extract_tool_result_images`（4234-4253 行）读取的形状。**Qoder 对图片读取确实写成这种形状，是推断，未经真实记录证实。**
- 脱敏：不适用（合成）；图片为 1x1 PNG；路径 `/Users/user/demo`。
- 使用：把 `base/` 复制到临时目录 T；`QoderParser::with_base_dir(T/projects)`；`get_conversation("audit-qoder-001")`。
- 会话 id：`audit-qoder-001`。
- 有图的工具调用：`call_img1`（`Read` 读 shot.png），结果为 `tool_result.content[]` 里的一个 base64 image 块；`toolUseResult` 同时带 `file.base64`（顶层副本，解析器不读）。
- 无图负例：`call_txt1`（`Bash`），结果为字符串 `hi`。
- 解析器现状：`qoder.rs` 自己不构造生产路径的 ToolResult（983 行只是对已有块的匹配改写，不构造）。user 记录走 `extract_user_content`（qoder.rs:773），其 `tool_result` 分支在 `claude.rs:3157-3164` 构造 ToolResult，`images` 取 `extract_tool_result_images`（`claude.rs:3152`，已填充）。assistant 记录走 `extract_assistant_content`（qoder.rs:802），其 `advisor_tool_result` 在 `claude.rs:3565-3572` 构造且 `images: Vec::new()`（advisor 服务端工具，不返回图片，可忽略）。`claude.rs:2831/2844`（hook 的 `tool_output` 记录，images 为空）属于 Claude 自己的记录解析，qoder.rs 不调用。
- 预计现状：`call_img1` images = 1（mime `image/png`）；`call_txt1` images = 0。
- 历史一列结论：能（经 Claude 提取器共用；样本为合成，格式待真实记录复核）
