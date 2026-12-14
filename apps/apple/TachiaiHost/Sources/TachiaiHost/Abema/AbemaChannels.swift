import TachiaiCore

/// ABEMA's public channel list, which needs no guest. A page tries its routes
/// with it (Android's `AbemaChannelCatalogStartup`), and what it reads then is
/// the page's first list.
actor AbemaChannels {
    private let instance: String
    private let routes: ProviderRoutes
    private let connection: any AbemaConnecting
    private let wallMs: @Sendable () -> Int64
    private var started: [AbemaChannel]?

    init(instance: String, routes: ProviderRoutes, connection: any AbemaConnecting, wallMs: @escaping @Sendable () -> Int64) {
        self.instance = instance
        self.routes = routes
        self.connection = connection
        self.wallMs = wallMs
    }

    /// Whether ABEMA answers on the route the page tries. The core says what a
    /// failure means for the next one.
    func attempt() async -> AttemptOutcome {
        started = nil
        var answer: AbemaPublicAnswer?
        do {
            let read = try await request()
            answer = read
            started = try channels(read)
            return .admitted
        } catch {
            if Task.isCancelled { return .rejected(rejection: StartupRejection(reason: .cancelled, transport: nil)) }
            report(error, answer)
            if error as? RouteRefused == .denied { return .rejected(rejection: StartupRejection(reason: .revoked, transport: nil)) }
            return .rejected(
                rejection: providerStartupRejection(
                    read: StartupRead(
                        transport: AbemaUnanswered(error)?.transport.map { transportRecordEvidence(record: $0) },
                        failure: abemaStartupReadFailure(failure: (error as? CatalogRefusal)?.failure ?? .temporary),
                        httpStatusSeen: answer != nil, cleanupConfirmed: true)))
        }
    }

    /// What the attempt read, once: a list asked for later is read again.
    func take() -> [AbemaChannel]? {
        defer { started = nil }
        return started
    }

    func read() async throws(CatalogRefusal) -> [AbemaChannel] {
        var answer: AbemaPublicAnswer?
        do {
            let read = try await request()
            answer = read
            return try channels(read)
        } catch {
            if !Task.isCancelled { report(error, answer) }
            throw error as? CatalogRefusal ?? CatalogRefusal(failure: .temporary)
        }
    }

    /// A status ABEMA refused the read with is no failure of it, and a route
    /// that did not start has an entry of its own.
    private func report(_ error: any Error, _ answer: AbemaPublicAnswer?) {
        if let answer {
            guard answer.status == 200 else { return }
            routes.failures.report(.catalogLoad, failureJournalAbemaChannelCategory(failure: .invalidResponse))
        } else if !(error is RouteRefused) {
            routes.failures.report(
                .catalogLoad, failureJournalAbemaChannelCategory(failure: .networkFailed),
                cause: AbemaUnanswered(error)?.transport.map { failureJournalTransportCategory(transport: $0) })
        }
    }

    private func request() async throws -> AbemaPublicAnswer {
        let limits = abemaRequestLimits()
        let request = AbemaPublicRequest(
            url: abemaRequestUrl(request: .channels) ?? "", accept: "application/json", timeoutMs: Int64(limits.readMs),
            budgetMs: Int64(playbackLimits().catalogRequestMs), answerBytes: Int(abemaResponseLimits().responseBytes))
        return try await routes.through(instance, for: .abemaCatalog) { [connection] path in
            try await connection.get(request, through: path)
        }
    }

    private func channels(_ answer: AbemaPublicAnswer) throws -> [AbemaChannel] {
        let now = wallMs()
        let retryAtMs = answer.status == 429 ? abemaRetryAtMs(retryAfter: answer.retryAfter, nowWallMs: now) : nil
        if case .failed(let failure, let retryAtMs) = abemaChannelStatusPlan(
            status: answer.status, retryAtMs: retryAtMs, nowWallMs: now)
        {
            throw CatalogRefusal(failure: failure, retryAtMs: retryAtMs)
        }
        guard abemaJsonContentType(value: answer.contentType), let body = answer.body.flatMap({ String(data: $0, encoding: .utf8) })
        else { throw CatalogRefusal(failure: .temporary) }
        return try abemaChannels(bodyText: body)
    }
}
