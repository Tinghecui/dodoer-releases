# Gemini 工具结果带图审计样本

- 来源：真实记录脱敏，图片两条按 gemini-cli 源码改写。依据：本机 `~/.gemini/tmp/<项目>/chats/session-*.jsonl` 里 read_file 读视频的真实记录（`toolCalls[].result[].functionResponse.response.__binary_injection__[].inlineData{data,mimeType}`，约 18 个会话）；本机没有读图片的真实记录。gemini-cli 0.54.4 的 `convertToFunctionResponse`（`packages/core/src/utils/generateContentResponseUtilities.ts`）只把音频、视频放进 `__binary_injection__`；图片放进 `functionResponse.parts`（支持多模态函数返回的模型），否则作为同级 `inlineData` 部件跟在 `functionResponse` 后面。记录里的 `toolCalls[].result` 就是这组部件（`result: call.response?.responseParts`）。
- 脱敏：路径改为 `/Users/user/demo`，会话/消息/项目哈希改为中性值，文本缩短，去掉 thoughts；所有图片数据换成统一的 1x1 PNG。
- 构造：`GeminiParser::with_base_dir(<临时目录>)`（`parsers/gemini.rs:39`），把 `base/` 整个复制到临时目录；`.project_root` 提供工作目录。
- 会话 id：`audit-gemini-001`
- 工具调用：
  - `read_file__read_file_1786444926070_0`：ReadFile 读 png，图在 `result[0].functionResponse.parts[0].inlineData`。预计 1 张图。
  - `read_file__read_file_1786444926070_1`：ReadFile 读纯文本 "hello text"，无图对照。预计 0 张。
  - `mcp_demo_screenshot_1786444926070_2`：MCP 截图，图是 `result[1].inlineData`（同级部件）。预计 1 张图。
  - `read_file__read_file_1786444926070_3`：ReadFile 读视频，照真实记录放在 `__binary_injection__`，mime `video/mp4`。不在图片白名单，预计 0 张。
- 解析器现状（#682 第 4 行后）：`parsers/gemini.rs` 的 `tool_result_images` 读上面三处 `inlineData`，每张经 `ImageData::tool_image`（统一的 mime 白名单和单张上限）。
- 历史一列结论：能。
