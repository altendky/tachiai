import TachiaiCore

/// Sends one provider instance's Twitch requests on its route. When the route
/// changed, stopped or did not start, a request is not sent another way: it is
/// unanswered.
public struct RoutedTwitch: TwitchExchange, TwitchOAuthExchange {
    typealias Send<Request> = @Sendable (Request, RoutePath) async throws(TwitchUnanswered) -> TwitchAnswer

    private let instance: String
    private let routes: ProviderRoutes
    private let api: Send<TwitchRequest>
    private let account: Send<TwitchOAuthRequest>

    #if canImport(Network)
    public init(_ instance: String, routes: ProviderRoutes) {
        self.init(
            instance, routes: routes,
            api: { request, path async throws(TwitchUnanswered) in try await TwitchConnection.send(request, through: path) },
            account: { request, path async throws(TwitchUnanswered) in
                try await TwitchOAuthConnection.send(request, through: path)
            })
    }
    #endif

    init(
        _ instance: String, routes: ProviderRoutes, api: @escaping Send<TwitchRequest>,
        account: @escaping Send<TwitchOAuthRequest>
    ) {
        self.instance = instance
        self.routes = routes
        self.api = api
        self.account = account
    }

    public func send(_ request: TwitchRequest) async throws(TwitchUnanswered) -> TwitchAnswer {
        // The hosts of each purpose are the core's.
        let purpose: RouteHostPurpose = switch request.api {
        case .helix: .twitchCatalog
        case .gql: .playback
        }
        return try await through(purpose) { [api] in try await api(request, $0) }
    }

    public func send(_ request: TwitchOAuthRequest) async throws(TwitchUnanswered) -> TwitchAnswer {
        try await through(.twitchCatalog) { [account] in try await account(request, $0) }
    }

    private func through(
        _ purpose: RouteHostPurpose, _ send: (RoutePath) async throws -> TwitchAnswer
    ) async throws(TwitchUnanswered) -> TwitchAnswer {
        do { return try await routes.through(instance, for: purpose, send) } catch {
            switch error {
            case let error as TwitchUnanswered: throw error
            // A peer may be out of reach for now, like Twitch itself. Nothing
            // was sent.
            case RouteRefused.notStarted(.failed):
                throw TwitchUnanswered(
                    unreached: true,
                    transport: RouteTransportEvidence(failure: .connect, phase: .connect, localCancellation: false))
            case RouteRefused.notStarted: throw TwitchUnanswered(unreached: true)
            default: throw TwitchUnanswered()
            }
        }
    }
}
