//! 可交出的 stdio 读写端：服务端原地换程序（#1982）时，一条连接的读端要能停在整行处、
//! 把「已经从内核读上来、还没切成整行」的字节交给下一代；写端在连接正常结束时不能把流关掉。
//!
//! 协议库自带的做法（`futures::io::BufReader::lines()`）把缓冲和拼了一半的行放在它自己的
//! 结构里，连接一丢就跟着丢了（技术验证 #1981 的结论，
//! `.cowork/journal/2026-12-01-handoff-spike.md`）。这里自己从读端读、自己按换行切行。
//!
//! 平时（没人停它的时候）切出来的行和 `BufReader::lines()` 一模一样：
//! - 去掉行尾的 `\n`，前面紧挨着的一个 `\r` 也去掉；
//! - 读端结束时最后一段没有换行的字节照样算一行（这时不去 `\r`）；
//! - 一行不是合法 UTF-8 时交出一个 `InvalidData` 错误，这一行丢掉，后面的行照常读；
//! - 行多长都行，多字节字符跨过读缓冲的边界不受影响。
//!
//! 现在每条连接都走这里（`agent_process::stdio_lines`）。交出连接（#1982 第 3 行，
//! `connection_handoff`）时先 [`HandoffControl::begin_handoff`]：停下、往流里插一行
//! 屏障（不算在交出的条数里）；停下以后读端不用丢掉，[`HandoffControl::parked_leftover`]
//! 就能拿到还没切成整行的字节，交接中止时 [`HandoffControl::resume`] 接着读。

use std::pin::Pin;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::task::{Context, Poll};

use futures::task::AtomicWaker;
use futures::{AsyncRead, AsyncWrite};

/// 一次从读端最多读多少字节，和 `futures::io::BufReader` 的默认缓冲一样大。
const READ_CHUNK: usize = 8 * 1024;

/// 交出连接时插进读端的那一行屏障的方法名。协议库一条一条按顺序分发，
/// 屏障被处理到时，它前面交出去的行都已经处理完了（见 `connection_handoff`）。
pub(crate) const BARRIER_METHOD: &str = "_codeg/handoff_barrier";

/// 屏障那一行：带上停下时一共交出去了几行。
fn barrier_line(emitted: usize) -> String {
    format!(r#"{{"jsonrpc":"2.0","method":"{BARRIER_METHOD}","params":{{"emitted":{emitted}}}}}"#)
}

/// 读端交出来的东西：读端本身，加上已经读上来、还没切成整行交出去的字节。
/// 下一代把 `leftover` 接在读端前面接着读。
// 交出连接（#1982 第 3 行）才读这两个字段，现在只有测试读。
#[cfg_attr(not(test), allow(dead_code))]
pub(crate) struct Handover<R> {
    pub(crate) reader: R,
    pub(crate) leftover: Vec<u8>,
}

struct Shared<R> {
    paused: AtomicBool,
    /// 每次被拉的时候登记的唤醒器：`pause`、`resume` 都叫醒它，
    /// 停下的那一刻读端正等在内核上也能马上停下来。
    waker: AtomicWaker,
    /// 停下以后先交出一行屏障（见 [`BARRIER_METHOD`]）。
    barrier_requested: AtomicBool,
    /// 停下来以后，缓冲里还没交出去的字节（停着的时候不会再变）。没停下是 `None`。
    parked: Mutex<Option<Vec<u8>>>,
    /// 交出去的条数（行和错误都算），交出连接前拿它和处理过的条数对。
    emitted: AtomicUsize,
    /// 读端被丢掉时把读端和剩下的字节放在这里。
    handover: Mutex<Option<Handover<R>>>,
}

/// 从外面管一个 [`HandoffLines`]：停下、接着读、看交出了几行、取走交出来的读端。
pub(crate) struct HandoffControl<R> {
    shared: Arc<Shared<R>>,
}

impl<R> Clone for HandoffControl<R> {
    fn clone(&self) -> Self {
        Self {
            shared: Arc::clone(&self.shared),
        }
    }
}

// `pause` 和 `take_handover` 现在只有测试用（交出连接走 `begin_handoff`、`parked_leftover`）。
#[cfg_attr(not(test), allow(dead_code))]
impl<R> HandoffControl<R> {
    /// 停下：之后不再交出任何一行，也不再从读端读。已经在缓冲里的整行留着不交。
    pub(crate) fn pause(&self) {
        self.shared.paused.store(true, Ordering::Release);
        self.shared.waker.wake();
    }

    /// 交出连接的第一步：停下，再交出一行屏障（见 [`BARRIER_METHOD`]）。
    pub(crate) fn begin_handoff(&self) {
        // 上一次留下的缓冲不算：这一次读端停住时重新记。
        *lock(&self.shared.parked) = None;
        self.shared.barrier_requested.store(true, Ordering::Release);
        self.pause();
    }

    /// 接着读（交接中止时用）：叫醒停在那里的读端。
    ///
    /// 清掉停着时的缓冲和放开 `paused` 在 `parked` 的锁里一起做；读端停住时也在这把锁里
    /// 先看 `paused` 再记缓冲，两边撞在一起也不会在接着读以后还留着一份旧缓冲。
    pub(crate) fn resume(&self) {
        self.shared
            .barrier_requested
            .store(false, Ordering::Release);
        {
            let mut parked = lock(&self.shared.parked);
            *parked = None;
            self.shared.paused.store(false, Ordering::Release);
        }
        self.shared.waker.wake();
    }

    /// 读端已经停下时，缓冲里还没交出去的字节（拼了一半的行和没交出去的整行）；
    /// 还没停下（还没被拉到停下的那一下）返回 `None`。
    pub(crate) fn parked_leftover(&self) -> Option<Vec<u8>> {
        lock(&self.shared.parked).clone()
    }

    /// 到现在为止交出去的条数（行和错误都算）。
    pub(crate) fn emitted(&self) -> usize {
        self.shared.emitted.load(Ordering::Acquire)
    }

    /// 读端被丢掉以后，取走它交出来的读端和剩下的字节；还没丢掉、或者已经取过，返回 `None`。
    pub(crate) fn take_handover(&self) -> Option<Handover<R>> {
        lock(&self.shared.handover).take()
    }
}

fn lock<T>(mutex: &Mutex<T>) -> std::sync::MutexGuard<'_, T> {
    mutex
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

/// 自己切行的读端，见模块说明。
pub(crate) struct HandoffLines<R> {
    reader: Option<R>,
    /// 读上来的字节；`buf[start..]` 是还没交出去的部分。
    buf: Vec<u8>,
    start: usize,
    /// `buf[start..start + scanned]` 里已经找过、没有换行，下次从后面接着找，
    /// 超长的行就不用每读一块都从头找一遍。
    scanned: usize,
    shared: Arc<Shared<R>>,
}

impl<R> HandoffLines<R> {
    // 产品代码都走 `with_leftover`（`agent_process::stdio_lines`），这个只有测试用。
    #[cfg(test)]
    pub(crate) fn new(reader: R) -> (Self, HandoffControl<R>) {
        Self::with_leftover(reader, Vec::new())
    }

    /// 和 [`Self::new`] 一样，只是缓冲里先放着 `leftover`：上一代读上来、还没切成整行的
    /// 字节（认领回来的连接，#1982 第 4 行），切行时排在读端读到的字节前面。
    pub(crate) fn with_leftover(reader: R, leftover: Vec<u8>) -> (Self, HandoffControl<R>) {
        let shared = Arc::new(Shared {
            paused: AtomicBool::new(false),
            waker: AtomicWaker::new(),
            barrier_requested: AtomicBool::new(false),
            parked: Mutex::new(None),
            emitted: AtomicUsize::new(0),
            handover: Mutex::new(None),
        });
        let lines = Self {
            reader: Some(reader),
            buf: leftover,
            start: 0,
            scanned: 0,
            shared: Arc::clone(&shared),
        };
        (lines, HandoffControl { shared })
    }

    /// 从 `buf[start..]` 切走 `len` 个字节当一行交出去（`len` 不含换行，`skip` 是换行占的字节数）。
    fn emit(&mut self, len: usize, skip: usize, strip_cr: bool) -> std::io::Result<String> {
        let mut end = self.start + len;
        if strip_cr && end > self.start && self.buf[end - 1] == b'\r' {
            end -= 1;
        }
        let line = String::from_utf8(self.buf[self.start..end].to_vec()).map_err(|_| {
            std::io::Error::new(
                std::io::ErrorKind::InvalidData,
                "stream did not contain valid UTF-8",
            )
        });
        self.start += len + skip;
        self.scanned = 0;
        if self.start == self.buf.len() {
            self.buf.clear();
            self.start = 0;
        }
        self.shared.emitted.fetch_add(1, Ordering::AcqRel);
        line
    }
}

impl<R: AsyncRead + Unpin> futures::Stream for HandoffLines<R> {
    type Item = std::io::Result<String>;

    fn poll_next(self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<Option<Self::Item>> {
        let this = self.get_mut();
        this.shared.waker.register(cx.waker());
        loop {
            if this.shared.paused.load(Ordering::Acquire) {
                if this.shared.barrier_requested.swap(false, Ordering::AcqRel) {
                    let emitted = this.shared.emitted.load(Ordering::Acquire);
                    return Poll::Ready(Some(Ok(barrier_line(emitted))));
                }
                {
                    // 在锁里再看一眼 `paused`（`resume` 也在这把锁里放开它）：已经被叫醒了
                    // 就不记缓冲，接着读；还停着就记下缓冲、等着。唤醒器上面已经登记过，
                    // 之后的 `resume` 一定叫得醒这里。
                    let mut parked = lock(&this.shared.parked);
                    if this.shared.paused.load(Ordering::Acquire) {
                        if parked.is_none() {
                            *parked = Some(this.buf[this.start..].to_vec());
                        }
                        return Poll::Pending;
                    }
                }
                continue;
            }
            let pending = &this.buf[this.start + this.scanned..];
            if let Some(pos) = pending.iter().position(|b| *b == b'\n') {
                let len = this.scanned + pos;
                return Poll::Ready(Some(this.emit(len, 1, true)));
            }
            this.scanned = this.buf.len() - this.start;

            let Some(reader) = this.reader.as_mut() else {
                return Poll::Ready(None);
            };
            // 读之前把已经交出去的字节挪走，缓冲不跟着连接一直长。
            if this.start > 0 {
                this.buf.drain(..this.start);
                this.start = 0;
            }
            let filled = this.buf.len();
            this.buf.resize(filled + READ_CHUNK, 0);
            let read = Pin::new(reader).poll_read(cx, &mut this.buf[filled..]);
            let n = match &read {
                Poll::Ready(Ok(n)) => *n,
                _ => 0,
            };
            this.buf.truncate(filled + n);
            match read {
                Poll::Ready(Ok(0)) => {
                    // 读端结束：最后一段没有换行的字节也算一行，和 `BufReader::lines()` 一样
                    // 这时不去掉 `\r`。
                    if this.buf.len() > this.start {
                        let len = this.buf.len() - this.start;
                        return Poll::Ready(Some(this.emit(len, 0, false)));
                    }
                    return Poll::Ready(None);
                }
                Poll::Ready(Ok(_)) => {}
                // 和 `BufReader::lines()` 一样，读出错（包括 `Interrupted`）原样交出去。
                Poll::Ready(Err(err)) => return Poll::Ready(Some(Err(err))),
                Poll::Pending => return Poll::Pending,
            }
        }
    }
}

impl<R> Drop for HandoffLines<R> {
    fn drop(&mut self) {
        if let Some(reader) = self.reader.take() {
            let leftover = self.buf.split_off(self.start);
            *lock(&self.shared.handover) = Some(Handover { reader, leftover });
        }
    }
}

/// 写端包一层：`close` 只 flush，不往下传。
///
/// 协议库在连接正常结束时会 `close` 写端；落到 socket 上是作用于整条流的 `shutdown`，
/// 下一代就写不进去了。交接用的写端不能让它关。fd 本身照旧在丢掉时关，只关自己这一份。
pub(crate) struct NoClose<W>(pub(crate) W);

impl<W: AsyncWrite + Unpin> AsyncWrite for NoClose<W> {
    fn poll_write(
        mut self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        buf: &[u8],
    ) -> Poll<std::io::Result<usize>> {
        Pin::new(&mut self.0).poll_write(cx, buf)
    }

    fn poll_write_vectored(
        mut self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        bufs: &[std::io::IoSlice<'_>],
    ) -> Poll<std::io::Result<usize>> {
        Pin::new(&mut self.0).poll_write_vectored(cx, bufs)
    }

    fn poll_flush(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<std::io::Result<()>> {
        Pin::new(&mut self.0).poll_flush(cx)
    }

    fn poll_close(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<std::io::Result<()>> {
        Pin::new(&mut self.0).poll_flush(cx)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use futures::{AsyncBufReadExt, AsyncWriteExt, Stream, StreamExt};
    use std::time::Duration;

    /// 每次最多交出 `sizes` 里轮到的那么多字节的读端，用来模拟读缓冲在任意位置被切开。
    struct Chunked {
        data: Vec<u8>,
        pos: usize,
        sizes: Vec<usize>,
        turn: usize,
        reads: Arc<AtomicUsize>,
    }

    impl Chunked {
        fn new(data: &[u8], sizes: &[usize]) -> Self {
            Self {
                data: data.to_vec(),
                pos: 0,
                sizes: sizes.to_vec(),
                turn: 0,
                reads: Arc::new(AtomicUsize::new(0)),
            }
        }
    }

    impl AsyncRead for Chunked {
        fn poll_read(
            mut self: Pin<&mut Self>,
            _cx: &mut Context<'_>,
            buf: &mut [u8],
        ) -> Poll<std::io::Result<usize>> {
            self.reads.fetch_add(1, Ordering::AcqRel);
            let size = self.sizes[self.turn % self.sizes.len()];
            self.turn += 1;
            let n = size.min(buf.len()).min(self.data.len() - self.pos);
            let pos = self.pos;
            buf[..n].copy_from_slice(&self.data[pos..pos + n]);
            self.pos += n;
            Poll::Ready(Ok(n))
        }
    }

    fn ours(data: &[u8], sizes: &[usize]) -> Vec<Result<String, std::io::ErrorKind>> {
        let (lines, _control) = HandoffLines::new(Chunked::new(data, sizes));
        futures::executor::block_on(
            lines
                .map(|line| line.map_err(|err| err.kind()))
                .collect::<Vec<_>>(),
        )
    }

    fn library(data: &[u8], sizes: &[usize]) -> Vec<Result<String, std::io::ErrorKind>> {
        let lines = futures::io::BufReader::new(Chunked::new(data, sizes)).lines();
        futures::executor::block_on(
            lines
                .map(|line| line.map_err(|err| err.kind()))
                .collect::<Vec<_>>(),
        )
    }

    const CHUNKINGS: &[&[usize]] = &[&[1], &[2, 3], &[7, 1, 4096], &[8192], &[100_000], &[3]];

    /// 切行结果和 `BufReader::lines()` 逐条一样，不管读缓冲在哪里被切开。
    fn assert_same_as_library(data: &[u8]) {
        for sizes in CHUNKINGS {
            assert_eq!(
                ours(data, sizes),
                library(data, sizes),
                "读法 {sizes:?}，输入 {:?}",
                String::from_utf8_lossy(&data[..data.len().min(80)])
            );
        }
    }

    #[test]
    fn splits_lines_exactly_like_the_library() {
        for data in [
            &b""[..],
            b"\n",
            b"\n\n\n",
            b"a\nb\nc\n",
            b"a\r\nb\r\n",
            b"a\r\r\nb\n",
            b"\r\n",
            b"\r",
            b"{\"jsonrpc\":\"2.0\",\"id\":1}\n{\"jsonrpc\":\"2.0\",\"id\":2}\n",
        ] {
            assert_same_as_library(data);
        }
        assert_eq!(
            ours(b"a\r\nb\n", &[1]),
            vec![Ok("a".into()), Ok("b".into())]
        );
    }

    /// 认领回来的连接（#1982 第 4 行）：上一代剩下的字节排在读端前面，拼了一半的行
    /// 和读端读到的后半截接成一整行。
    #[test]
    fn leftover_bytes_come_before_the_reader() {
        for sizes in CHUNKINGS {
            let (lines, _control) = HandoffLines::with_leftover(
                Chunked::new(b"lf\":2}\nlast\n", sizes),
                b"{\"whole\":1}\n{\"ha".to_vec(),
            );
            let got = futures::executor::block_on(
                lines
                    .map(|line| line.map_err(|err| err.kind()))
                    .collect::<Vec<_>>(),
            );
            assert_eq!(
                got,
                vec![
                    Ok("{\"whole\":1}".into()),
                    Ok("{\"half\":2}".into()),
                    Ok("last".into())
                ],
                "读法 {sizes:?}"
            );
        }
    }

    #[test]
    fn the_last_line_without_a_newline_still_arrives() {
        for data in [&b"tail"[..], b"a\nlast", b"a\nlast\r", b"a\r\n\r"] {
            assert_same_as_library(data);
        }
        assert_eq!(
            ours(b"a\nlast\r", &[3]),
            vec![Ok("a".into()), Ok("last\r".into())]
        );
    }

    #[test]
    fn multibyte_characters_split_across_reads_stay_whole() {
        let mut data = Vec::new();
        for i in 0..200 {
            data.extend_from_slice(format!("{i}:{}\n", "行😀é".repeat(i * 13 % 997)).as_bytes());
        }
        assert_same_as_library(&data);
        assert_eq!(ours(&data, &[1]).len(), 200);
    }

    #[test]
    fn a_very_long_line_arrives_whole_and_quickly() {
        let long = "长".repeat(2 * 1024 * 1024);
        let data = format!("first\n{long}\nlast\n");
        let started = std::time::Instant::now();
        let got = ours(data.as_bytes(), &[8192]);
        assert!(
            started.elapsed() < Duration::from_secs(10),
            "6 MiB 的一行不该每读一块都从头找换行：{:?}",
            started.elapsed()
        );
        // 不用 assert_eq：对不上时打出 6 MiB 的字符串没法看。
        assert_eq!(got.len(), 3);
        assert_eq!(got[0], Ok("first".into()));
        assert!(got[1] == Ok(long), "长行完整到达");
        assert_eq!(got[2], Ok("last".into()));
    }

    #[test]
    fn an_invalid_utf8_line_is_an_error_and_reading_goes_on() {
        let data = b"ok\n\xff\xfe bad\nafter\n\xc3";
        assert_same_as_library(data);
        assert_eq!(
            ours(data, &[2]),
            vec![
                Ok("ok".into()),
                Err(std::io::ErrorKind::InvalidData),
                Ok("after".into()),
                Err(std::io::ErrorKind::InvalidData),
            ]
        );
    }

    #[test]
    fn a_paused_reader_hands_over_its_reader_and_unsplit_bytes() {
        let data = b"one\ntwo\nthree\nfour-half";
        let reader = Chunked::new(data, &[9]);
        let reads = Arc::clone(&reader.reads);
        let (mut lines, control) = HandoffLines::new(reader);
        futures::executor::block_on(async {
            assert_eq!(lines.next().await.unwrap().unwrap(), "one");
            assert_eq!(control.emitted(), 1);
            control.pause();
            let reads_before = reads.load(Ordering::Acquire);
            let waker = futures::task::noop_waker();
            let mut cx = Context::from_waker(&waker);
            assert!(Pin::new(&mut lines).poll_next(&mut cx).is_pending());
            assert_eq!(control.emitted(), 1, "停下以后不再交出行");
            assert_eq!(
                reads.load(Ordering::Acquire),
                reads_before,
                "停下以后不再从读端读"
            );
        });
        assert!(control.take_handover().is_none(), "还没丢掉就取不到");
        drop(lines);
        let Handover { reader, leftover } = control.take_handover().expect("丢掉时交出读端");
        // 第一次读了 9 个字节 "one\ntwo\nt"："one" 交出去了，剩下的原样交出。
        assert_eq!(leftover, b"two\nt");
        assert_eq!(reader.pos, 9);
        assert!(control.take_handover().is_none(), "只能取一次");
    }

    #[test]
    fn a_resumed_reader_is_woken_and_goes_on() {
        let (mut lines, control) = HandoffLines::new(Chunked::new(b"a\nb\n", &[1]));
        futures::executor::block_on(async {
            assert_eq!(lines.next().await.unwrap().unwrap(), "a");
            control.pause();
            let resumer = {
                let control = control.clone();
                std::thread::spawn(move || {
                    std::thread::sleep(Duration::from_millis(50));
                    control.resume();
                })
            };
            assert_eq!(lines.next().await.unwrap().unwrap(), "b");
            resumer.join().unwrap();
            assert!(lines.next().await.is_none());
        });
        assert_eq!(control.emitted(), 2);
    }

    /// 交出连接：停下以后先交出一行屏障（带停下时交出的行数，不算在里面），再停住，
    /// 不丢掉读端也拿得到缓冲里剩下的字节；接着读时一行不丢。
    #[test]
    fn begin_handoff_emits_a_barrier_then_parks_with_the_unsplit_bytes() {
        let reader = Chunked::new(b"one\ntwo\nthree\nfour-half", &[9]);
        let reads = Arc::clone(&reader.reads);
        let (mut lines, control) = HandoffLines::new(reader);
        futures::executor::block_on(async {
            assert_eq!(lines.next().await.unwrap().unwrap(), "one");
            control.begin_handoff();
            let barrier = lines.next().await.unwrap().unwrap();
            let barrier: serde_json::Value = serde_json::from_str(&barrier).unwrap();
            assert_eq!(barrier["method"], BARRIER_METHOD);
            assert_eq!(barrier["params"]["emitted"], 1);
            assert!(barrier.get("id").is_none(), "屏障是通知，不要应答");
            assert_eq!(control.emitted(), 1, "屏障不算交出的行");
            let reads_before = reads.load(Ordering::Acquire);
            let waker = futures::task::noop_waker();
            let mut cx = Context::from_waker(&waker);
            assert!(Pin::new(&mut lines).poll_next(&mut cx).is_pending());
            assert_eq!(
                reads.load(Ordering::Acquire),
                reads_before,
                "停下以后不再读"
            );
            assert_eq!(control.parked_leftover().as_deref(), Some(&b"two\nt"[..]));

            control.resume();
            assert!(control.parked_leftover().is_none(), "接着读以后不算停着");
            let rest: Vec<String> = lines.map(|line| line.unwrap()).collect().await;
            assert_eq!(rest, vec!["two", "three", "four-half"]);
        });
        assert_eq!(control.emitted(), 4);
    }

    /// 上一次交接中止、`resume` 和读端停下撞在一起时可能留下的旧缓冲：下一次交接开始时
    /// 不能把它当成这一次停下时剩下的字节交出去，要等读端这一次真的停住。
    #[test]
    fn a_new_handoff_never_reports_a_stale_parked_buffer() {
        let reader = Chunked::new(b"one\ntwo\nthree-half", &[64]);
        let (mut lines, control) = HandoffLines::new(reader);
        futures::executor::block_on(async {
            assert_eq!(lines.next().await.unwrap().unwrap(), "one");
            control.begin_handoff();
            let _barrier = lines.next().await.unwrap().unwrap();
            let waker = futures::task::noop_waker();
            let mut cx = Context::from_waker(&waker);
            assert!(Pin::new(&mut lines).poll_next(&mut cx).is_pending());
            control.resume();
            // 撞车时读端在 `resume` 之后才把缓冲写进去。
            *lock(&control.shared.parked) = Some(b"stale".to_vec());
            assert_eq!(lines.next().await.unwrap().unwrap(), "two");

            control.begin_handoff();
            assert!(
                control.parked_leftover().is_none(),
                "读端这一次还没停住，不能交出上一次的旧缓冲"
            );
            let _barrier = lines.next().await.unwrap().unwrap();
            assert!(Pin::new(&mut lines).poll_next(&mut cx).is_pending());
            assert_eq!(
                control.parked_leftover().as_deref(),
                Some(&b"three-half"[..])
            );
        });
    }

    /// 读端正等在内核上（读不到东西）时停下：马上被叫醒、停住，不用等下一批字节。
    #[test]
    fn pausing_wakes_a_reader_waiting_on_the_kernel() {
        struct Never;
        impl AsyncRead for Never {
            fn poll_read(
                self: Pin<&mut Self>,
                _cx: &mut Context<'_>,
                _buf: &mut [u8],
            ) -> Poll<std::io::Result<usize>> {
                Poll::Pending
            }
        }
        struct CountWake(AtomicUsize);
        impl futures::task::ArcWake for CountWake {
            fn wake_by_ref(arc_self: &Arc<Self>) {
                arc_self.0.fetch_add(1, Ordering::AcqRel);
            }
        }
        let (mut lines, control) = HandoffLines::new(Never);
        let wakes = Arc::new(CountWake(AtomicUsize::new(0)));
        let waker = futures::task::waker(Arc::clone(&wakes));
        let mut cx = Context::from_waker(&waker);
        assert!(Pin::new(&mut lines).poll_next(&mut cx).is_pending());
        assert!(control.parked_leftover().is_none());
        control.begin_handoff();
        assert_eq!(wakes.0.load(Ordering::Acquire), 1, "停下时叫醒读端");
        assert!(matches!(
            Pin::new(&mut lines).poll_next(&mut cx),
            Poll::Ready(Some(Ok(_)))
        ));
        assert!(Pin::new(&mut lines).poll_next(&mut cx).is_pending());
        assert_eq!(control.parked_leftover(), Some(Vec::new()));
    }

    /// 记下 flush / close 的写端。
    #[derive(Default)]
    struct Recorder {
        written: Vec<u8>,
        flushes: usize,
        closes: usize,
    }

    impl AsyncWrite for Recorder {
        fn poll_write(
            mut self: Pin<&mut Self>,
            _cx: &mut Context<'_>,
            buf: &[u8],
        ) -> Poll<std::io::Result<usize>> {
            self.written.extend_from_slice(buf);
            Poll::Ready(Ok(buf.len()))
        }

        fn poll_flush(
            mut self: Pin<&mut Self>,
            _cx: &mut Context<'_>,
        ) -> Poll<std::io::Result<()>> {
            self.flushes += 1;
            Poll::Ready(Ok(()))
        }

        fn poll_close(
            mut self: Pin<&mut Self>,
            _cx: &mut Context<'_>,
        ) -> Poll<std::io::Result<()>> {
            self.closes += 1;
            Poll::Ready(Ok(()))
        }
    }

    #[test]
    fn closing_the_writer_only_flushes() {
        let mut writer = NoClose(Recorder::default());
        futures::executor::block_on(async {
            writer.write_all(b"line\n").await.unwrap();
            writer.close().await.unwrap();
        });
        assert_eq!(writer.0.written, b"line\n");
        assert_eq!(writer.0.closes, 0, "close 不往下传");
        assert!(writer.0.flushes >= 1, "close 时 flush");
    }
}
