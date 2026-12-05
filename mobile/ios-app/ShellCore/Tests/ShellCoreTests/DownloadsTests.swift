import XCTest
@testable import ShellCore

final class DownloadsTests: XCTestCase {
    func testAttachmentResponsesAreDownloads() {
        XCTAssertTrue(responseIsDownload(contentDisposition: "attachment", canShowMIMEType: true))
        XCTAssertTrue(responseIsDownload(contentDisposition: #"attachment; filename="a.zip""#, canShowMIMEType: true))
        XCTAssertTrue(responseIsDownload(contentDisposition: " Attachment; filename*=UTF-8''%E5%9B%BE.png", canShowMIMEType: true))
        // 显示不了的类型也存
        XCTAssertTrue(responseIsDownload(contentDisposition: nil, canShowMIMEType: false))
    }

    func testPagesAndInlineAreNotDownloads() {
        XCTAssertFalse(responseIsDownload(contentDisposition: nil, canShowMIMEType: true))
        XCTAssertFalse(responseIsDownload(contentDisposition: "inline", canShowMIMEType: true))
        XCTAssertFalse(responseIsDownload(contentDisposition: #"inline; filename="attachment.png""#, canShowMIMEType: true))
    }

    func testSafeDownloadName() {
        XCTAssertEqual(safeDownloadName("V All.png"), "V All.png")
        XCTAssertEqual(safeDownloadName("../../etc/passwd"), "_.._etc_passwd")
        XCTAssertEqual(safeDownloadName("  "), "download")
        XCTAssertEqual(safeDownloadName(".."), "download")
        XCTAssertEqual(safeDownloadName("a\nb.txt"), "a_b.txt")
        XCTAssertEqual(safeDownloadName("截图.png"), "截图.png")
        XCTAssertEqual(safeDownloadName(String(repeating: "x", count: 300)).count, 200)
    }
}
