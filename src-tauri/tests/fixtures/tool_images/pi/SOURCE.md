# Pi 工具结果图片样本

- 来源：逼真的合成样本。本机没有 `~/.pi/agent/sessions`，无真实记录。依据：`parsers/pi.rs` 的注释（约 1141-1146 行）写明 pi 的 `read` 读图返回 `[{type:"text",text:"Read image file […]"},{type:"image",data,mimeType}]`，以及 pi.rs 现有测试 `sample_records`/`header` 的记录形状（session 头、message、toolResult、bashExecution）。
- 脱敏：不涉及真实数据；图片为 1x1 PNG（image/png），路径用 `/Users/user/demo`。
- 会话 id：`audit-pi-001`（文件名 uuid 部分同为 `audit-pi-001`）。
- 有图的工具调用：id `call_img`，工具 `read`；记录里该 toolResult 的 content 带 `{type:"image"}`。
- 负例：`call_txt`（`bash`，纯文本）；另有 `bashExecution` 记录 `b1`，解析后 tool_use_id 为 `bash-b1`，pi 格式里它只有 `output` 字符串，无法带图。
- 解析器现状：`get_conversation` 经 `parse_message_record` 的 `toolResult` 分支，`images: content_images(...)`（pi.rs:881），所以 `call_img` 的 images 为 1 个。`parse_compaction`（pi.rs:964）与 `parse_bash_execution`（pi.rs:1084）写死 `Vec::new()`，对应记录（compaction、bashExecution）格式本身没有图片字段，属于正确写法。`call_txt` 的 images 为 0，`bash-b1` 为 0。
- 历史一列结论：能（样本为合成，格式依据解析器注释；`bashExecution` 记录本身只有字符串输出）
