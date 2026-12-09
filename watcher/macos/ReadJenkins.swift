import Foundation
import WebKit

// This executable has no interactive window. The interactive login helper owns
// the separate authentication flow. Only these GET routes may reuse its cookies.
let root = "https://cloud.wolfssl-test.com/jenkins/"
let profile = UUID(uuidString: "5ae5394e-9a6d-4355-8063-28049eb301be")!
struct Read {
    let url: URL
    let limit: Int
    let tail: Bool
}
func endpoint(_ args: [String]) -> Read? {
    if args == ["identity"] { return Read(url: URL(string: root + "whoAmI/api/json")!, limit: 16000, tail: false) }
    guard args.count >= 2, args[1].hasPrefix(root) else { return nil }
    let build = String(args[1].dropFirst(root.count))
    let numbered = #"^(?:job/[A-Za-z0-9_-](?:[A-Za-z0-9_.()-]|%(?:20|28|29|40|2B))*/)+[1-9][0-9]*/$"#
    guard build.rangeOfCharacter(from: .controlCharacters) == nil,
          build.range(of: numbered, options: .regularExpression) != nil else { return nil }
    var suffix: String
    var limit = 1048576
    switch (args[0], args.count) {
    case ("metadata", 2): suffix = "api/json?tree=number,artifacts%5BrelativePath%5D"; limit = 262144
    case ("console", 2): suffix = "consoleText"; limit = 196608
    case ("tests", 2): suffix = "testReport/api/json?tree=suites%5Bcases%5BclassName,name,status,errorDetails%5D%5D"
    case ("artifact", 3):
        let name = args[2]
        guard name.utf8.count <= 400, !name.contains("\\"), !name.contains("%"),
              name.range(of: #"[?#:\x00-\x1f\x7f]"#, options: .regularExpression) == nil,
              name.split(separator: "/", omittingEmptySubsequences: false).allSatisfy({ !$0.isEmpty && $0 != "." && $0 != ".." }),
              name.range(of: #"(?i)\.(log|txt|xml|trx|zip)$"#, options: .regularExpression) != nil,
              name.range(of: #"(?i)config|credential|password|secret|token|(?:^|[/_.-])env(?:$|[/_.-])"#, options: .regularExpression) == nil,
              name.range(of: #"(?i)test|fail|junit|console|output|build.?log|diagnostic|\.trx$"#, options: .regularExpression) != nil,
              let encoded = name.addingPercentEncoding(withAllowedCharacters: CharacterSet.alphanumerics.union(CharacterSet(charactersIn: "/-._~"))) else { return nil }
        suffix = "artifact/" + encoded
    default: return nil
    }
    guard let url = URL(string: root + build + suffix) else { return nil }
    return Read(url: url, limit: limit, tail: args[0] == "console")
}
final class Transfer: NSObject, URLSessionDataDelegate, @unchecked Sendable {
    let limit: Int
    var data = Data()
    init(_ limit: Int) { self.limit = limit }
    func urlSession(_ session: URLSession, task: URLSessionTask, willPerformHTTPRedirection response: HTTPURLResponse,
                    newRequest request: URLRequest, completionHandler: @escaping (URLRequest?) -> Void) { completionHandler(nil) }
    func urlSession(_ session: URLSession, dataTask: URLSessionDataTask, didReceive response: URLResponse,
                    completionHandler: @escaping (URLSession.ResponseDisposition) -> Void) {
        guard let http = response as? HTTPURLResponse, [200,206].contains(http.statusCode),
              response.expectedContentLength <= Int64(limit), response.mimeType != "text/html" else {
            completionHandler(.cancel); return
        }
        completionHandler(.allow)
    }
    func urlSession(_ session: URLSession, dataTask: URLSessionDataTask, didReceive chunk: Data) {
        guard chunk.count <= limit - data.count else { exit(1) }
        data.append(chunk)
    }
    func urlSession(_ session: URLSession, task: URLSessionTask, didCompleteWithError error: Error?) {
        guard error == nil else { exit(1) }
        FileHandle.standardOutput.write(data)
        exit(0)
    }
}
guard #available(macOS 14.0, *), let read = endpoint(Array(CommandLine.arguments.dropFirst())) else { exit(2) }
MainActor.assumeIsolated {
    let store = WKWebsiteDataStore(forIdentifier: profile)
    store.httpCookieStore.getAllCookies { cookies in
        let config = URLSessionConfiguration.ephemeral
        config.urlCredentialStorage = nil
        config.urlCache = nil
        config.timeoutIntervalForResource = 9
        // URLSession handles cookie domain, path, expiry and secure attributes.
        for cookie in cookies { config.httpCookieStorage?.setCookie(cookie) }
        var request = URLRequest(url: read.url)
        request.httpMethod = "GET"
        if read.tail { request.setValue("bytes=-\(read.limit)", forHTTPHeaderField: "Range") }
        let session = URLSession(configuration: config, delegate: Transfer(read.limit), delegateQueue: nil)
        session.dataTask(with: request).resume()
    }
    RunLoop.main.run()
}
