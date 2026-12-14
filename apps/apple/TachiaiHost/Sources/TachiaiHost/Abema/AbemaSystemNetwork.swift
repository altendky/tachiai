import Foundation
import TachiaiCore

/// Sends an instance's ABEMA requests only while it uses the phone's own
/// network. These requests cannot take a saved route yet, so they are refused
/// instead of going out without it.
struct AbemaSystemNetwork: AbemaCodeSource, AbemaPages, AbemaConnecting {
    let instance: String
    let records: RecordStore
    let parts: AbemaParts

    func code() async throws -> AbemaCode {
        try await require()
        return try await parts.code.code()
    }

    func get(_ request: AbemaPublicRequest) async throws -> AbemaPublicAnswer {
        try await require()
        return try await parts.connection.get(request)
    }

    func open(_ contents: AbemaPageContents) async throws -> any AbemaPage {
        try await require()
        return Page(page: try await parts.pages.open(contents), network: self)
    }

    private func require() async throws(CatalogRefusal) {
        let route = try? await records.providers().instances.first { $0.id == instance }?.routes.first
        guard route == .system else { throw CatalogRefusal(failure: .unsupported) }
    }

    /// A route may be chosen while the page is open.
    private struct Page: AbemaPage {
        let page: any AbemaPage
        let network: AbemaSystemNetwork

        func call(_ step: AbemaPageStep) async throws(AbemaPageEnded) -> String? {
            if step.sends {
                do { try await network.require() } catch {
                    await page.close()
                    throw AbemaPageEnded()
                }
            }
            return try await page.call(step)
        }

        func close() async { await page.close() }
    }
}
