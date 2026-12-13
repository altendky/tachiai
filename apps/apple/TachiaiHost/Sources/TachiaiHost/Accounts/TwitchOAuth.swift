import TachiaiCore

/// A request to one of Twitch's account endpoints, as the core made it. Its
/// form or header carries a secret.
public struct TwitchOAuthRequest: Sendable, Redacted {
    let endpoint: TwitchOauthEndpoint
    /// The form of a POST; nil for a GET.
    let form: String?
    let authorization: String?
    /// For how long it is sent again when Twitch was not reached; zero for a
    /// request sent only once.
    let patienceMs: Int64

    /// Nil when the core refuses the secret.
    private init?(_ endpoint: TwitchOauthEndpoint, form: String? = nil, authorization: String? = nil, patienceMs: Int64 = 0) {
        guard form != nil || authorization != nil else { return nil }
        self.endpoint = endpoint
        self.form = form
        self.authorization = authorization
        self.patienceMs = patienceMs
    }

    static var device: TwitchOAuthRequest { TwitchOAuthRequest(.device, form: twitchDeviceForm())! }

    /// A poll's code may be sent again, unlike a refresh token.
    static func poll(_ deviceCode: String, patienceMs: Int64 = 0) -> TwitchOAuthRequest? {
        TwitchOAuthRequest(.token, form: revealTwitchDeviceTokenForm(deviceCode: deviceCode), patienceMs: patienceMs)
    }

    static func validate(_ access: TwitchToken) -> TwitchOAuthRequest? {
        TwitchOAuthRequest(.validate, authorization: revealTwitchValidateAuthorization(accessToken: access.reveal()))
    }

    static func refresh(_ refresh: TwitchToken) -> TwitchOAuthRequest? {
        TwitchOAuthRequest(.token, form: revealTwitchRefreshForm(refreshToken: refresh.reveal()))
    }

    static func revoke(_ access: TwitchToken) -> TwitchOAuthRequest? {
        TwitchOAuthRequest(.revoke, form: revealTwitchRevokeForm(accessToken: access.reveal()))
    }
}

/// Sends account requests to Twitch. An answer whose body the core does not
/// read (`twitchOauthReadsBody`) has none.
public protocol TwitchOAuthExchange: Sendable {
    func send(_ request: TwitchOAuthRequest) async throws(TwitchUnanswered) -> TwitchAnswer
}

/// An answer to a token request, read: its tokens stay out of any printout.
struct TwitchIssued: Sendable, Redacted {
    let access: TwitchToken
    let grant: TwitchTokenGrant
    let lifetimeMs: Int64?

    /// Nil for tokens the model refuses.
    init?(access: String, refresh: String, lifetimeMs: Int64?) {
        guard let grant = try? twitchTokenGrant(accessToken: access, refreshToken: refresh, expiresInMs: lifetimeMs)
        else { return nil }
        self.access = TwitchToken(access)
        self.grant = grant
        self.lifetimeMs = lifetimeMs
    }
}
