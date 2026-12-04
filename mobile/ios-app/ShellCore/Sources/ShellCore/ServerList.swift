// 已保存的服务器列表：名字、地址、上次打开的是哪台。2026-12-01 起存在应用自己这里（UserDefaults），
// 不再存启动页的 localStorage：服务器管理挪进了网页的设置（cowork-codeg#1986），服务器的网页读不到
// 启动页那个来源的 localStorage，只能经壳的接口（ShellBridge）来读写。
// 地址的整理规则照搬启动页的 servers.js（normalizeServerUrl），测试也一条条搬了。

import Foundation

/// 一台保存了的服务器。`name` 没起名字时是空字符串。`account`：手机上记着这台的登录时是登录的名字
/// （手动填令牌的是空字符串），没记着是 nil；令牌本身不在这里，在 `SecretStorage`（钥匙串）里。
public struct SavedServer: Codable, Equatable {
    public var url: String
    public var name: String
    public var account: String?

    public init(url: String, name: String = "", account: String? = nil) {
        self.url = url
        self.name = name
        self.account = account
    }
}

/// 存登录令牌的地方；应用里是钥匙串（App/Keychain.swift），测试里换成内存的。
public protocol SecretStorage: AnyObject {
    func secret(forKey key: String) -> String?
    func setSecret(_ value: String?, forKey key: String)
}

public final class MemorySecretStorage: SecretStorage {
    public private(set) var values: [String: String] = [:]
    public init() {}
    public func secret(forKey key: String) -> String? { values[key] }
    public func setSecret(_ value: String?, forKey key: String) { values[key] = value }
}

/// 操作没做成的原因，原样（rawValue）告诉网页。
public enum ServerListError: String, Error, Equatable {
    case invalid, duplicate, notFound, current
}

/// 存列表用的键值存储；应用里是 UserDefaults，测试里换成内存的。
public protocol ServerListStorage: AnyObject {
    func data(forKey key: String) -> Data?
    func set(_ value: Any?, forKey key: String)
}

extension UserDefaults: ServerListStorage {}

public final class ServerList {
    static let key = "coteam.servers.v1"

    private struct Stored: Codable {
        var servers: [SavedServer]
        var last: String?
    }

    private let storage: ServerListStorage
    private let secrets: SecretStorage
    public private(set) var servers: [SavedServer]
    private var lastURL: String?

    public init(storage: ServerListStorage, secrets: SecretStorage = MemorySecretStorage()) {
        self.storage = storage
        self.secrets = secrets
        let stored = storage.data(forKey: Self.key).flatMap { try? JSONDecoder().decode(Stored.self, from: $0) }
        servers = stored?.servers ?? []
        lastURL = stored?.last
    }

    private func save() {
        let data = try? JSONEncoder().encode(Stored(servers: servers, last: lastURL))
        storage.set(data, forKey: Self.key)
    }

    /// 上次打开的服务器；已经不在列表里的不算。
    public var last: String? {
        guard let lastURL, servers.contains(where: { $0.url == lastURL }) else { return nil }
        return lastURL
    }

    /// 记下这次打开的服务器。
    public func remember(_ url: String) {
        lastURL = url
        save()
    }

    /// 列表里和 `page`（网页视图现在的地址）同源的那台：页面在服务器的子路径、登录页上也认得出来。
    public func server(matching page: URL?) -> String? {
        guard let page else { return nil }
        return servers.first { URL(string: $0.url).map { sameOrigin($0, page) } ?? false }?.url
    }

    /// 添加一台，返回整理后的地址。带了令牌（没有门户的服务器，手动填的）就同时记下这台的登录。
    public func add(_ input: String, name: String = "", token: String = "") -> Result<String, ServerListError> {
        guard let url = Self.normalize(input) else { return .failure(.invalid) }
        guard !servers.contains(where: { $0.url == url }) else { return .failure(.duplicate) }
        let token = Self.trimmed(token)
        servers.append(SavedServer(url: url, name: Self.trimmed(name), account: token.isEmpty ? nil : ""))
        if !token.isEmpty { secrets.setSecret(token, forKey: Self.tokenKey(url)) }
        save()
        return .success(url)
    }

    /// 改一台的地址和名字，位置不变；改的是上次打开的那台，记录跟着改。
    public func update(_ url: String, newInput: String, name: String) -> Result<String, ServerListError> {
        guard let index = servers.firstIndex(where: { $0.url == url }) else { return .failure(.notFound) }
        guard let newURL = Self.normalize(newInput) else { return .failure(.invalid) }
        if newURL != url, servers.contains(where: { $0.url == newURL }) { return .failure(.duplicate) }
        servers[index].url = newURL
        servers[index].name = Self.trimmed(name)
        if newURL != url {
            // 登录跟着这一条走（改地址多半是同一台换了个写法）
            for key in [Self.tokenKey, Self.previousKey] {
                secrets.setSecret(secrets.secret(forKey: key(url)), forKey: key(newURL))
                secrets.setSecret(nil, forKey: key(url))
            }
        }
        if lastURL == url { lastURL = newURL }
        save()
        return .success(newURL)
    }

    /// 删一台；`current` 是正在用的那台，不能删。删的是上次打开的那台，记录也一起忘掉。
    public func remove(_ url: String, current: String?) -> Result<Void, ServerListError> {
        guard servers.contains(where: { $0.url == url }) else { return .failure(.notFound) }
        guard url != current else { return .failure(.current) }
        servers.removeAll { $0.url == url }
        secrets.setSecret(nil, forKey: Self.tokenKey(url))
        secrets.setSecret(nil, forKey: Self.previousKey(url))
        if lastURL == url { lastURL = nil }
        save()
        return .success(())
    }

    // MARK: 每台服务器自己记住的登录（cowork-codeg#2064）

    static func tokenKey(_ url: String) -> String { "token:\(url)" }
    static func previousKey(_ url: String) -> String { "previous:\(url)" }

    /// 记下这台的登录：网页换到「我的设备」令牌后交过来。`account` 是登录的名字。
    public func setCredential(_ url: String, token: String, account: String) -> Result<Void, ServerListError> {
        guard let index = servers.firstIndex(where: { $0.url == url }) else { return .failure(.notFound) }
        let token = Self.trimmed(token)
        guard !token.isEmpty else { return .failure(.invalid) }
        secrets.setSecret(token, forKey: Self.tokenKey(url))
        servers[index].account = Self.trimmed(account)
        save()
        return .success(())
    }

    /// 忘记这台的登录。令牌留作「上次的」：下次在这台登录时交给门户沿用「我的设备」里的同一条，
    /// 不会每退出一次就多一台设备。
    public func clearCredential(_ url: String) -> Result<Void, ServerListError> {
        guard let index = servers.firstIndex(where: { $0.url == url }) else { return .failure(.notFound) }
        if let token = secrets.secret(forKey: Self.tokenKey(url)) {
            secrets.setSecret(token, forKey: Self.previousKey(url))
            secrets.setSecret(nil, forKey: Self.tokenKey(url))
        }
        servers[index].account = nil
        save()
        return .success(())
    }

    /// 这台上次忘记的令牌（换新令牌时的 previous）。现在记着的令牌不从这里给出去（cowork-codeg#2299）：
    /// 网页只在这台没记着登录时才换令牌，用不到它。
    public func previousCredential(_ url: String) -> String? {
        secrets.secret(forKey: Self.previousKey(url))
    }

    /// 记着登录的服务器：来源（`location.origin` 的写法）→ 令牌。地址整理过（小写、去掉默认端口），
    /// 来源就是地址里路径前面那一段。
    public func credentialsByOrigin() -> [String: String] {
        var result: [String: String] = [:]
        for server in servers where server.account != nil {
            guard let token = secrets.secret(forKey: Self.tokenKey(server.url)) else { continue }
            result[Self.origin(of: server.url)] = token
        }
        return result
    }

    static func origin(of url: String) -> String {
        guard let range = url.range(of: "://") else { return url }
        let rest = url[range.upperBound...]
        let end = rest.firstIndex { "/?#".contains($0) } ?? rest.endIndex
        return String(url[..<end])
    }

    /// 把启动页 localStorage 里旧的列表搬过来（升级后第一次打开启动页时）。已经有的不重复加，
    /// 应用里还没有上次打开的记录时用旧的。
    public func importLegacy(urls: [String], names: [String: String], last legacyLast: String?) {
        for url in urls {
            guard let normalized = Self.normalize(url),
                  !servers.contains(where: { $0.url == normalized }) else { continue }
            servers.append(SavedServer(url: normalized, name: Self.trimmed(names[url] ?? "")))
        }
        if lastURL == nil, let legacyLast, let normalized = Self.normalize(legacyLast),
           servers.contains(where: { $0.url == normalized }) {
            lastURL = normalized
        }
        save()
    }

    private static func trimmed(_ s: String) -> String {
        s.trimmingCharacters(in: .whitespacesAndNewlines)
    }

    /// 主机名是不是 IP 或本地名字（这些补 http，其他补 https）。
    static func isLocalHost(_ host: String) -> Bool {
        let h = host.lowercased()
        if h.hasPrefix("[") { return true }
        let parts = h.split(separator: ".", omittingEmptySubsequences: false)
        if parts.count == 4, parts.allSatisfy({ !$0.isEmpty && $0.count <= 3 && $0.allSatisfy(\.isNumber) }) {
            return true
        }
        if h == "localhost" || h.hasSuffix(".localhost") || h.hasSuffix(".local") { return true }
        return !h.contains(".")
    }

    /// 把用户输入的地址整理成服务器地址：没写协议的，IP 或本地名字补 http://，其他补 https://；
    /// 协议和主机名小写、去掉默认端口和末尾的斜杠。不是 http/https 地址、解析不了的返回 nil。
    public static func normalize(_ input: String) -> String? {
        var raw = input.trimmingCharacters(in: .whitespacesAndNewlines)
        if raw.isEmpty { return nil }
        if raw.range(of: #"^[a-z][a-z0-9+.-]*://"#, options: [.regularExpression, .caseInsensitive]) == nil {
            // 主机名到第一个 / ? # 为止，再去掉端口
            let authority = String(raw.prefix { !"/?#".contains($0) })
            let host: String
            if authority.hasPrefix("["), let close = authority.firstIndex(of: "]") {
                host = String(authority[...close])
            } else {
                host = authority.replacingOccurrences(of: #":\d*$"#, with: "", options: .regularExpression)
            }
            if host.isEmpty { return nil }
            raw = (isLocalHost(host) ? "http://" : "https://") + raw
        }
        guard let parts = URLComponents(string: raw),
              let scheme = parts.scheme?.lowercased(), scheme == "http" || scheme == "https",
              var host = parts.host?.lowercased(), !host.isEmpty
        else { return nil }
        if host.contains(":"), !host.hasPrefix("[") { host = "[\(host)]" }
        var result = "\(scheme)://\(host)"
        if let port = parts.port, port != (scheme == "https" ? 443 : 80) { result += ":\(port)" }
        result += parts.percentEncodedPath.isEmpty ? "/" : parts.percentEncodedPath
        if let query = parts.percentEncodedQuery { result += "?\(query)" }
        if let fragment = parts.percentEncodedFragment { result += "#\(fragment)" }
        while result.hasSuffix("/") { result.removeLast() }
        return result
    }
}
