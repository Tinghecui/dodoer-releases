# Kiro 工具结果图片夹具

- 来源：逼真的合成样本（本机 `~/.kiro` 只有 `skills/`，没有会话记录）。
- 依据：`parsers/kiro.rs` 的模块注释与测试常量（`<id>.jsonl` + `<id>.json`，`ToolResults` 记录的 `toolResult.content[]` 为 `text` / `json` / `image` 项，见 392-398 行注释与 433-437 行）；图片项采用同文件 `image_data`（253-277 行）读取的 `{"format","source":{"kind":"bytes","data":[字节数组]}}`。**Kiro 在工具结果里确实写出 image 项，是解析器作者的说明加推断，未经本机真实记录证实。**
- 脱敏：不适用（合成）；图片为 1x1 PNG（字节数组形式）；路径 `/Users/user/demo`。
- 使用：把 `base/` 复制到临时目录 T；`KiroParser::with_base_dir(T)`（T 即 sessions 目录，直接放 `<id>.jsonl` / `<id>.json`）；`get_conversation("audit-kiro-001")`。
- 会话 id：`audit-kiro-001`。
- 有图的工具调用：`tooluse_img1`（`read`，Image 模式），结果 content 为一个 `image` 项，状态 success。
- 无图负例：`tooluse_txt1`（`shell`），结果为 `json` 项（stdout `hi`）。
- 解析器现状：`kiro.rs` 中生产代码只有一处构造 `ContentBlock::ToolResult`：443-450 行（`tool_result_blocks`，由 790 行调用）。`images` 在 433-437 行填充（`Some("image")` 分支调用 `image_data`），不是写死空值。其余出现（233 行匹配、1233 行起为测试）不构造。
- 预计现状：`tooluse_img1` images = 1（mime `image/png`）；`tooluse_txt1` images = 0。
- 历史一列结论：能（解析器已读取 image 项；样本为合成，格式待真实记录复核）
