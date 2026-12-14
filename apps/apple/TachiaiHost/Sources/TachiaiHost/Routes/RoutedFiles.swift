#if canImport(ImageIO)
import Foundation

/// One provider instance's public files, read on its route or not at all.
public struct RoutedFiles: PublicFiles {
    private let instance: String
    private let routes: ProviderRoutes

    public init(_ instance: String, routes: ProviderRoutes) {
        self.instance = instance
        self.routes = routes
    }

    public func read(_ url: String, limit: Int, accept: String) async -> Data? {
        try? await routes.through(instance, for: .playback) {
            await PublicDownloads().read(url, limit: limit, accept: accept, through: $0)
        }
    }
}
#endif
