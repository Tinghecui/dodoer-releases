// 盖在网页上的「连不上」提示（cowork-codeg#2162）：页面没出来、或者停在网页的加载画面上时显示，
// 不管网页的脚本跑没跑起来都看得到。盖着时壳在后台探测服务器，连上了自己重开（见 ShellViewController）。
import UIKit

final class UnreachableOverlay: UIView {
    var onRetry: (() -> Void)?
    var onSwitchServer: (() -> Void)?

    private let titleLabel = UILabel()
    private let spinner = UIActivityIndicatorView(style: .medium)

    override init(frame: CGRect) {
        super.init(frame: frame)
        backgroundColor = .systemBackground

        titleLabel.font = .preferredFont(forTextStyle: .headline)
        titleLabel.textAlignment = .center
        titleLabel.numberOfLines = 0

        let detail = UILabel()
        detail.text = "检查网络或 Tailscale；连上后会自动重试"
        detail.font = .preferredFont(forTextStyle: .subheadline)
        detail.textColor = .secondaryLabel
        detail.textAlignment = .center
        detail.numberOfLines = 0

        var retryConfig = UIButton.Configuration.filled()
        retryConfig.title = "重连"
        let retry = UIButton(configuration: retryConfig, primaryAction: UIAction { [weak self] _ in
            self?.onRetry?()
        })

        var switchConfig = UIButton.Configuration.plain()
        switchConfig.title = "换服务器"
        let switchServer = UIButton(configuration: switchConfig, primaryAction: UIAction { [weak self] _ in
            self?.onSwitchServer?()
        })

        let stack = UIStackView(arrangedSubviews: [titleLabel, detail, spinner, retry, switchServer])
        stack.axis = .vertical
        stack.alignment = .center
        stack.spacing = 12
        stack.setCustomSpacing(20, after: spinner)
        stack.translatesAutoresizingMaskIntoConstraints = false
        addSubview(stack)
        NSLayoutConstraint.activate([
            stack.centerYAnchor.constraint(equalTo: centerYAnchor),
            stack.leadingAnchor.constraint(equalTo: layoutMarginsGuide.leadingAnchor),
            stack.trailingAnchor.constraint(equalTo: layoutMarginsGuide.trailingAnchor),
        ])
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) { fatalError() }

    func show(server: String) {
        titleLabel.text = "连不上 \(server)"
    }

    /// 正在重开或探测时转圈
    var busy: Bool = false {
        didSet { busy ? spinner.startAnimating() : spinner.stopAnimating() }
    }
}
