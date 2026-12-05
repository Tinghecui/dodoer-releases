//! 自动化到点时要发出去的提示词。保存时允许「只有显示文字、没有提示块」
//! （`validate_draft`），所以运行和入队都要在提示块为空时补一个文本块，
//! 否则到点只会报 `prompt is empty`。

use crate::acp::types::PromptInputBlock;
use crate::models::AutomationConfig;

/// 发起会话时要发送的提示块：原样解析 `prompt_blocks`；
/// 为空且显示文字不空时，补一个内容是显示文字原文的文本块。
pub(super) fn run_prompt_blocks(cfg: &AutomationConfig) -> Result<Vec<PromptInputBlock>, String> {
    let mut blocks = cfg
        .prompt_blocks
        .iter()
        .map(|v| serde_json::from_value::<PromptInputBlock>(v.clone()))
        .collect::<Result<Vec<_>, _>>()
        .map_err(|e| format!("bad prompt blocks: {e}"))?;
    if blocks.is_empty() && !cfg.display_text.trim().is_empty() {
        blocks.push(PromptInputBlock::Text {
            text: cfg.display_text.clone(),
        });
    }
    Ok(blocks)
}

/// 入队计划建待办时用的 `prompt_blocks`（待办存的是 JSON）：
/// 已有提示块原样带过去；为空就放同一个文本块，免得待办启动时报 `prompt is empty`。
pub(super) fn task_prompt_blocks(cfg: &AutomationConfig) -> Vec<serde_json::Value> {
    if !cfg.prompt_blocks.is_empty() || cfg.display_text.trim().is_empty() {
        return cfg.prompt_blocks.clone();
    }
    let block = PromptInputBlock::Text {
        text: cfg.display_text.clone(),
    };
    serde_json::to_value(&block)
        .map(|v| vec![v])
        .unwrap_or_default()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn cfg(value: serde_json::Value) -> AutomationConfig {
        serde_json::from_value(value).unwrap()
    }

    #[test]
    fn text_only_launch_sends_one_text_block() {
        let omitted = cfg(serde_json::json!({ "display_text": "summarize the logs" }));
        let empty = cfg(serde_json::json!({
            "display_text": "summarize the logs",
            "prompt_blocks": [],
        }));
        for c in [omitted, empty] {
            assert_eq!(
                run_prompt_blocks(&c).unwrap(),
                vec![PromptInputBlock::Text {
                    text: "summarize the logs".to_string()
                }]
            );
        }
    }

    #[test]
    fn existing_blocks_are_sent_as_is() {
        let c = cfg(serde_json::json!({
            "display_text": "shown in the list",
            "prompt_blocks": [{ "type": "text", "text": "the real prompt" }],
        }));
        assert_eq!(
            run_prompt_blocks(&c).unwrap(),
            vec![PromptInputBlock::Text {
                text: "the real prompt".to_string()
            }]
        );
        assert_eq!(task_prompt_blocks(&c), c.prompt_blocks);
    }

    #[test]
    fn nothing_to_send_stays_empty() {
        let c = cfg(serde_json::json!({ "display_text": "   ", "prompt_blocks": [] }));
        assert!(run_prompt_blocks(&c).unwrap().is_empty());
        assert!(task_prompt_blocks(&c).is_empty());
    }

    #[test]
    fn text_only_enqueue_gives_the_task_one_text_block() {
        let c = cfg(serde_json::json!({
            "action": "enqueue_task",
            "display_text": "triage new issues",
        }));
        let blocks = task_prompt_blocks(&c);
        assert_eq!(
            blocks,
            vec![serde_json::json!({ "type": "text", "text": "triage new issues" })]
        );
        // 待办启动时按 PromptInputBlock 解析，这一块要读得回来。
        let parsed: PromptInputBlock = serde_json::from_value(blocks[0].clone()).unwrap();
        assert_eq!(
            parsed,
            PromptInputBlock::Text {
                text: "triage new issues".to_string()
            }
        );
    }
}
