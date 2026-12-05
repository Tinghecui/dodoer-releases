//! 技能文件开头的读取：只读前 4096 字节（frontmatter 一定在里面，正文可能很大），
//! 读到的末尾截在半个 UTF-8 字符上时丢掉这半个字符再解码。

use std::fs;
use std::io::Read;
use std::path::Path;

/// 读技能文件开头的 4096 字节，按 UTF-8 解码。文件打不开、读不了、中间有非法字节
/// 时返回 None。
pub(crate) fn read_skill_head(path: &Path) -> Option<String> {
    let mut buf = Vec::with_capacity(SKILL_HEAD_BYTES as usize);
    fs::File::open(path)
        .ok()?
        .take(SKILL_HEAD_BYTES)
        .read_to_end(&mut buf)
        .ok()?;
    decode_head(buf)
}

const SKILL_HEAD_BYTES: u64 = 4096;

/// 解码读到的开头。只是末尾截了半个字符（`error_len()` 为 None）时，截到最后一个
/// 完整字符再解码；其他错误（中间有非法字节）返回 None。
fn decode_head(buf: Vec<u8>) -> Option<String> {
    match String::from_utf8(buf) {
        Ok(s) => Some(s),
        Err(err) if err.utf8_error().error_len().is_none() => {
            let valid = err.utf8_error().valid_up_to();
            let mut bytes = err.into_bytes();
            bytes.truncate(valid);
            String::from_utf8(bytes).ok()
        }
        Err(_) => None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    // 「繁」是 3 个字节：E7 B9 81。
    const FAN: &[u8] = "繁".as_bytes();

    #[test]
    fn decode_head_drops_one_trailing_byte_of_a_cut_char() {
        let mut buf = b"name: x\n".to_vec();
        buf.extend_from_slice(&FAN[..1]);
        assert_eq!(decode_head(buf).as_deref(), Some("name: x\n"));
    }

    #[test]
    fn decode_head_drops_two_trailing_bytes_of_a_cut_char() {
        let mut buf = b"name: x\n".to_vec();
        buf.extend_from_slice(&FAN[..2]);
        assert_eq!(decode_head(buf).as_deref(), Some("name: x\n"));
    }

    #[test]
    fn decode_head_keeps_a_whole_trailing_char() {
        let mut buf = b"name: x\n".to_vec();
        buf.extend_from_slice(FAN);
        assert_eq!(decode_head(buf).as_deref(), Some("name: x\n繁"));
    }

    #[test]
    fn decode_head_rejects_an_invalid_byte_in_the_middle() {
        let mut buf = b"name: ".to_vec();
        buf.push(0xFF);
        buf.extend_from_slice(b"x\n");
        assert_eq!(decode_head(buf), None);
    }

    #[test]
    fn read_skill_head_of_a_missing_file_is_none() {
        let tmp = tempfile::tempdir().unwrap();
        assert_eq!(read_skill_head(&tmp.path().join("missing.md")), None);
    }
}
