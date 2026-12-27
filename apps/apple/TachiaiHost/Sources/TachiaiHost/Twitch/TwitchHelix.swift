import TachiaiCore

/// Why a Helix read gave no page.
enum TwitchHelixRefusal: Error {
    /// The account gave no token.
    case access(TwitchAccessRefusal)
    /// Twitch did not answer, with how the connection failed, if it did.
    case unanswered(TransportRecord?)
    /// Twitch's answer could not be read.
    case unreadable
    /// The read was cancelled while it waited to be repeated.
    case cancelled
    /// The core's reading of Twitch's answer, with when to try again.
    case failed(CatalogPageFailure, retryAtMs: Int64?)
}

/// Reads Twitch's Helix API with an account's token. Which answers are
/// repeated, and once with a new token, is the core's
/// (`twitchHelixStatusPlan`).
struct TwitchHelix: Sendable {
    let access: any TwitchAccess
    let exchange: any TwitchExchange
    let wallMs: @Sendable () -> Int64

    func read<Page>(
        _ query: TwitchHelixQuery, instance: String, _ read: @Sendable (Int32, String) throws -> Page
    ) async throws(TwitchHelixRefusal) -> Page {
        guard let url = twitchHelixUrl(query: query) else { throw .failed(.invalidInput, retryAtMs: nil) }
        var retries = TwitchHelixRetries(refreshed: false, retriedService: false)
        var token = try await token(for: instance, refused: nil)
        while true {
            guard let headers = revealTwitchHelixHeaders(accessToken: token.reveal()) else {
                throw .access(TwitchAccessRefusal(.loginRejected))
            }
            let answer: TwitchAnswer
            do {
                answer = try await exchange.send(
                    TwitchRequest(
                        api: .helix, url: url, body: nil, headers: headers,
                        answerBytes: Int(twitchHelixLimits().responseBytes)))
            } catch { throw .unanswered(error.transport) }
            let now = wallMs()
            let plan = twitchHelixStatusPlan(
                operation: twitchHelixOperation(query: query), status: answer.status,
                retryAtMs: answer.status == 429 ? twitchHelixRetryAtMs(resetHeader: answer.rateReset, nowWallMs: now) : nil,
                retries: retries, nowWallMs: now)
            switch plan {
            case .read:
                guard let body = answer.status == 200 ? answer.body : "", let page = try? read(answer.status, body) else {
                    throw .unreadable
                }
                return page
            case .refresh:
                token = try await self.token(for: instance, refused: token)
                retries.refreshed = true
            case .retry(let afterMs):
                do { try await Task.sleep(for: .milliseconds(afterMs)) } catch { throw .cancelled }
                retries.retriedService = true
            case .failed(let failure, let retryAtMs): throw .failed(failure, retryAtMs: retryAtMs)
            }
        }
    }

    private func token(for instance: String, refused: TwitchToken?) async throws(TwitchHelixRefusal) -> TwitchToken {
        do { return try await access.token(for: instance, refused: refused) } catch { throw .access(error) }
    }
}
