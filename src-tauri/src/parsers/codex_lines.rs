//! Codex 记录的逐行读取。
//!
//! `BufRead::lines()` 遇到一行不是合法 UTF-8 就返回错误，调用方原来用
//! `map_while(Result::ok)` 接着它，于是第一行坏字节之后的消息全丢，而且当作
//! 读完了不报错。这里把两种情况分开：坏行只跳过这一行（记一条只带行号的
//! 警告），真正的读取或解压错误照样返回 `Err`。

use std::io::{self, BufRead};

/// 逐行读出 `reader` 里的文字行，去掉行尾的 `\n` 和 `\r`；最后一行没有换行
/// 也保留。不是 UTF-8 的行跳过；读取出错时返回这个错误并结束。
pub(crate) fn lines(reader: impl BufRead) -> impl Iterator<Item = io::Result<String>> {
    let mut reader = reader;
    let mut line_no: usize = 0;
    let mut done = false;
    std::iter::from_fn(move || loop {
        if done {
            return None;
        }
        let mut buf = Vec::new();
        match reader.read_until(b'\n', &mut buf) {
            Ok(0) => {
                done = true;
                return None;
            }
            Ok(_) => {
                line_no += 1;
                while matches!(buf.last(), Some(b'\n' | b'\r')) {
                    buf.pop();
                }
                match String::from_utf8(buf) {
                    Ok(line) => return Some(Ok(line)),
                    Err(_) => {
                        tracing::warn!(
                            line = line_no,
                            "skipping a Codex record line that is not UTF-8"
                        );
                        continue;
                    }
                }
            }
            Err(err) if err.kind() == io::ErrorKind::Interrupted => continue,
            Err(err) => {
                done = true;
                return Some(Err(err));
            }
        }
    })
}

#[cfg(test)]
mod tests {
    use super::lines;
    use std::io::{self, BufReader, Read};

    /// 先给出 `data`，读完以后返回一个读取错误。
    struct FailsAfter {
        data: io::Cursor<Vec<u8>>,
    }

    impl Read for FailsAfter {
        fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
            let n = self.data.read(buf)?;
            if n == 0 {
                return Err(io::Error::other("disk went away"));
            }
            Ok(n)
        }
    }

    #[test]
    fn a_read_error_is_returned_not_swallowed() {
        let reader = BufReader::new(FailsAfter {
            data: io::Cursor::new(b"first\nsecond\n".to_vec()),
        });
        let mut it = lines(reader);
        assert_eq!(it.next().unwrap().unwrap(), "first");
        assert_eq!(it.next().unwrap().unwrap(), "second");
        let err = it.next().expect("the error comes through").unwrap_err();
        assert_eq!(err.to_string(), "disk went away");
        assert!(it.next().is_none(), "reading stops after the error");
    }

    #[test]
    fn crlf_is_trimmed_and_the_last_unterminated_line_is_kept() {
        let got: Vec<String> = lines(&b"one\r\ntwo\n\nthree"[..])
            .collect::<io::Result<_>>()
            .expect("no read error");
        assert_eq!(got, vec!["one", "two", "", "three"]);
    }

    #[test]
    fn an_undecodable_line_is_skipped_and_reading_goes_on() {
        let got: Vec<String> = lines(&b"one\n\xff\nthree\n"[..])
            .collect::<io::Result<_>>()
            .expect("a bad line is not an error");
        assert_eq!(got, vec!["one", "three"]);
    }
}
