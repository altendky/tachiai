#if canImport(ImageIO)
import Foundation
import ImageIO
import TachiaiCore

/// Public files over the device's own connection, or a route, each with a session of its
/// own, so that none waits on a connection that went stale while the app was
/// suspended. Nothing is cached, no cookie is sent or kept, and a redirect is
/// not followed.
public final class PublicDownloads: NSObject, PublicFiles, URLSessionTaskDelegate {
    public func read(_ url: String, limit: Int, accept: String) async -> Data? {
        await read(url, limit: limit, accept: accept, through: .system)
    }

    func read(_ url: String, limit: Int, accept: String, through path: RoutePath) async -> Data? {
        guard let address = URL(string: url), address.scheme == "https" else { return nil }
        let configuration = URLSessionConfiguration.ephemeral
        configuration.httpCookieStorage = nil
        configuration.httpShouldSetCookies = false
        configuration.urlCache = nil
        configuration.urlCredentialStorage = nil
        configuration.requestCachePolicy = .reloadIgnoringLocalCacheData
        configuration.timeoutIntervalForRequest = Double(nativeHostLimits().httpsGetTimeoutMs) / 1000
        guard let proxies = try? path.proxies() else { return nil }
        configuration.proxyConfigurations = proxies
        let session = URLSession(configuration: configuration)
        defer { session.invalidateAndCancel() }
        var request = URLRequest(url: address)
        request.setValue(accept, forHTTPHeaderField: "Accept")
        guard let (bytes, response) = try? await session.bytes(for: request, delegate: self),
            (response as? HTTPURLResponse)?.statusCode == 200, response.expectedContentLength <= Int64(limit)
        else { return nil }
        var file = Data()
        do {
            for try await byte in bytes {
                file.append(byte)
                if file.count > limit { return nil }
            }
        } catch {
            return nil
        }
        return file
    }

    public func urlSession(
        _ session: URLSession, task: URLSessionTask, willPerformHTTPRedirection response: HTTPURLResponse,
        newRequest request: URLRequest
    ) async -> URLRequest? {
        nil
    }
}

/// A preview sheet as the system decodes it. An image never changes, so it
/// may be read anywhere.
public final class ScrubSheetImage: ScrubSheet, @unchecked Sendable {
    public let image: CGImage

    /// Nil when it is no image, or larger than `largest` pixels either way.
    public init?(_ file: Data, largest: Int) {
        let options = [kCGImageSourceShouldCache: false] as CFDictionary
        guard let source = CGImageSourceCreateWithData(file as CFData, options),
            let properties = CGImageSourceCopyPropertiesAtIndex(source, 0, options) as? [CFString: Any],
            let width = properties[kCGImagePropertyPixelWidth] as? Int, (1...largest).contains(width),
            let height = properties[kCGImagePropertyPixelHeight] as? Int, (1...largest).contains(height),
            let image = CGImageSourceCreateImageAtIndex(
                source, 0, [kCGImageSourceShouldCacheImmediately: true] as CFDictionary)
        else { return nil }
        self.image = image
    }

    public var width: Int { image.width }
    public var height: Int { image.height }
    public var bytes: Int { image.bytesPerRow * image.height }
}

extension ScrubPreview {
    /// The picture alone.
    public var picture: CGImage? {
        (sheet as? ScrubSheetImage)?.image.cropping(
            to: CGRect(x: Int(bounds.left), y: Int(bounds.top), width: Int(bounds.width), height: Int(bounds.height)))
    }
}
#endif
