import Foundation
#if canImport(FoundationNetworking)
import FoundationNetworking
#endif
import TachiaiCore

/// An answer to a request for a page of the account's My List or History:
/// its status, a 200's body, already checked, and a 429's `Retry-After`.
struct AbemaCollectionReply: Sendable {
    let status: Int32
    let body: String?
    var retryAfter: String?
}

/// ABEMA's requests for the account's lists of one instance (Android's
/// `AbemaCollectionTransport`): a GET with only the bearer.
protocol AbemaCollectionExchange: Sendable {
    func get(_ instance: String, url: String, bearer: String, timeoutMs: Int64) async throws -> AbemaCollectionReply
}

/// Each request on the instance's route for the account's lists, as
/// Android's `AbemaMyListHttpTransport`: no cookie, cache or redirect; a 200
/// must be JSON of at most the core's size, in strict UTF-8.
struct RoutedAbemaCollections: AbemaCollectionExchange {
    let routes: ProviderRoutes

    func get(_ instance: String, url: String, bearer: String, timeoutMs: Int64) async throws -> AbemaCollectionReply {
        guard let parsed = URL(string: url), parsed.scheme == "https" else { throw AbemaAccountUnanswered() }
        var request = URLRequest(url: parsed)
        request.setValue("application/json", forHTTPHeaderField: "Accept")
        request.setValue("Bearer \(bearer)", forHTTPHeaderField: "Authorization")
        let limit = Int(abemaResponseLimits().responseBytes)
        do {
            return try await routes.through(instance, for: .abemaAccountCollection) { path in
                let answer = try await sendOnce(
                    request, through: path, timeoutMs: timeoutMs, budgetMs: timeoutMs, answerBytes: limit, reads: { $0 == 200 })
                let status = Int32(answer.response.statusCode)
                guard status == 200 else {
                    let retryAfter = status == 429 ? answer.response.value(forHTTPHeaderField: "Retry-After") : nil
                    return AbemaCollectionReply(status: status, body: nil, retryAfter: retryAfter)
                }
                guard abemaJsonContentType(value: answer.response.value(forHTTPHeaderField: "Content-Type")),
                    let body = answer.body, let text = String(data: body, encoding: .utf8)
                else { throw AbemaAccountUnanswered() }
                return AbemaCollectionReply(status: status, body: text)
            }
        } catch { throw AbemaAccountUnanswered() }
    }
}

/// The account's My List and History on one provider page (#1838), as
/// Android's `AbemaCollectionAccountBinding`s and
/// `AbemaAccountCollectionsCatalog` give them: read-only, with the saved
/// account validated once for both lists and each list proven by its own
/// first page, which its first browse then shows. The rules are the core's:
/// a list's access (`abema_catalog_access`,
/// `abema_collection_first_page_access`), its request
/// (`abema_collection_url`), its pages (`abema_my_list`, `abema_history`,
/// `abema_collection_entries_valid`) and what a page's status means
/// (`abema_collection_plan`). The grant goes only to ABEMA's own list
/// requests, over the instance's route; it, the pages and ABEMA's
/// continuations stay in memory.
actor AbemaAccountLists {
    /// The saved account as both lists use it.
    private enum Account: Sendable {
        case validated(AbemaFeedGrant)
        /// The lists' access without it.
        case denied(CatalogAccess)
    }

    /// One list's access, and what proved it.
    private struct ListState: Sendable {
        var access: CatalogAccess
        /// The account its first page was read with, while it is available.
        var grant: AbemaFeedGrant?
        /// Its first page, kept for the first browse.
        var seed: AbemaCollectionPage?
    }

    /// A page's answer.
    private struct Answer: Sendable {
        let status: Int32
        /// A 200's page, when it may be shown.
        var page: AbemaCollectionPage?
        /// A 429's `Retry-After`, as the core reads it.
        var retryAtMs: Int64?
    }

    /// Only a Debug build writes each list request's step and HTTP status;
    /// Release writes nothing of the lists.
    static var debugLog: @Sendable (String) -> Void {
        #if DEBUG
        return AbemaAccountLog.write
        #else
        return { _ in }
        #endif
    }

    private let instance: String
    private let accounts: AbemaAccountAccess
    private let exchange: any AbemaCollectionExchange
    private let clock: AccountClock
    /// Renews the instance's expired saved account, joining a renewal in
    /// flight: whether it was renewed.
    private let renew: (@Sendable (String) async -> Bool)?
    private let log: @Sendable (String) -> Void
    private let limits = abemaAccountLimits()
    /// The account's validation, which both lists join.
    private var account: Task<Account, Never>?
    /// Each list's proof, which its callers join.
    private var proofs: [AbemaCollection: Task<ListState, Never>] = [:]
    private var lists: [AbemaCollection: ListState] = [:]

    init(
        instance: String, accounts: AbemaAccountAccess, exchange: any AbemaCollectionExchange, clock: AccountClock,
        renew: (@Sendable (String) async -> Bool)? = nil, log: @escaping @Sendable (String) -> Void = AbemaAccountLists.debugLog
    ) {
        self.instance = instance
        self.accounts = accounts
        self.exchange = exchange
        self.clock = clock
        self.renew = renew
        self.log = log
    }

    // MARK: Access

    /// A list's access (Android's binding's `access`): the first time, the
    /// account is validated and the list's first page read; once the
    /// account is no longer the one validated, or no longer usable, the list
    /// is not verified, or needs reconnection when it expired.
    func access(_ collection: AbemaCollection) async -> CatalogAccess {
        let list = await list(collection)
        guard let grant = list.grant else { return list.access }
        if await accounts.held(instance, grant) { return lists[collection]?.access ?? .notVerified }
        return lost(collection, grant)
    }

    private func list(_ collection: AbemaCollection) async -> ListState {
        if let list = lists[collection] { return list }
        let proof = proofs[collection] ?? Task { await self.prove(collection) }
        proofs[collection] = proof
        let proven = await proof.value
        if lists[collection] == nil { lists[collection] = proven }
        return lists[collection] ?? proven
    }

    /// Android's `validate`: the account, then the list's first page, which
    /// the core's proof rule reads (#1494, #1553): a valid page proves the
    /// list, a refusal needs the account again, anything else is not
    /// verified.
    private func prove(_ collection: AbemaCollection) async -> ListState {
        let grant: AbemaFeedGrant
        switch await validated() {
        case .denied(let access): return ListState(access: access)
        case .validated(let validated): grant = validated
        }
        guard let answer = try? await read(collection, grant, next: nil), await accounts.held(instance, grant) else {
            return ListState(access: .notVerified)
        }
        let proven = abemaCollectionFirstPageAccess(status: answer.status, pageValid: answer.page != nil)
        let access = Self.access(list: .proven(access: proven))
        guard access == .available else { return ListState(access: access) }
        return ListState(access: access, grant: grant, seed: answer.page)
    }

    private func validated() async -> Account {
        let validation = account ?? Task { await self.validate() }
        account = validation
        return await validation.value
    }

    /// The saved account, validated as a feed's is; it never becomes a
    /// guest's. An expired one waits once for its renewal and is validated
    /// again when it was renewed, as Android's account access for its
    /// catalog does.
    private func validate() async -> Account {
        var result = await acquire()
        if case .failure(let failed) = result, failed.failure == .expired || failed.failure == .cancelled, let renew,
            await accounts.savedExpired(instance), await renew(instance)
        {
            result = await acquire()
        }
        // The shared core's catalog access (#1553): a guest has nothing
        // saved; a failure leaves the saved account's status unproven.
        switch result {
        case .success(.guest): return .denied(Self.access(saved: false, status: .missing))
        case .success(.account(let grant)): return .validated(grant)
        case .failure(let failed):
            return .denied(
                Self.access(expired: failed.failure == .expired, status: abemaAccountFailureStatus(failure: failed.failure)))
        }
    }

    private func acquire() async -> Result<AbemaFeedAccount, AbemaFeedAccountFailed> {
        do throws(AbemaFeedAccountFailed) { return .success(try await accounts.acquire(instance)) } catch { return .failure(error) }
    }

    /// The list's account is no longer usable (Android's `invalidate`).
    private func lost(_ collection: AbemaCollection, _ grant: AbemaFeedGrant) -> CatalogAccess {
        guard let list = lists[collection], list.grant == grant else { return lists[collection]?.access ?? .notVerified }
        let usable = abemaAccountWallUsable(
            acceptedWallMs: grant.account.acceptedAtMs, expiresWallMs: grant.account.expiresAtMs, lastWallMs: 0,
            nowWallMs: clock.wallMs())
        let access = Self.access(expired: !usable)
        lists[collection] = ListState(access: access)
        return access
    }

    /// A settled list's access by the shared core's rule
    /// (`abema_catalog_access`), as Android's binding gives it.
    private static func access(
        saved: Bool = true, expired: Bool = false, status: AbemaAccountStatus = .connected, list: AbemaCollectionState = .absent
    ) -> CatalogAccess {
        abemaCatalogAccess(checking: false, saved: saved, expired: expired, status: status, list: list) ?? .notVerified
    }

    // MARK: Pages

    /// One page of the list (Android's `AbemaAccountCollectionsCatalog.browse`):
    /// the first, which its proof read, once, or the page ABEMA's `next`
    /// continues to. Browsing never changes ABEMA's lists or the saved
    /// account.
    func page(_ collection: AbemaCollection, next: String?) async throws(CatalogRefusal) -> AbemaCollectionPage {
        guard await access(collection) == .available, let grant = lists[collection]?.grant else {
            throw CatalogRefusal(failure: .accessRequired)
        }
        if next == nil, let seed = lists[collection]?.seed {
            lists[collection]?.seed = nil
            return seed
        }
        let answer: Answer
        do { answer = try await read(collection, grant, next: next) } catch {
            if await accounts.held(instance, grant) { throw CatalogRefusal(failure: .temporary) }
            _ = lost(collection, grant)
            throw CatalogRefusal(failure: .accessRequired)
        }
        guard await accounts.held(instance, grant) else {
            _ = lost(collection, grant)
            throw CatalogRefusal(failure: .accessRequired)
        }
        switch abemaCollectionPlan(status: answer.status, retryAtMs: answer.retryAtMs, nowWallMs: clock.wallMs()) {
        case .read:
            guard let page = answer.page else { throw CatalogRefusal(failure: .temporary) }
            return page
        case .failed(let failure, let retryAtMs):
            // Android's `collectionRefused`: the saved account stays, but the
            // list needs it again.
            if failure == .accessRequired, lists[collection]?.grant == grant {
                lists[collection] = ListState(access: Self.access(list: .proven(access: .authorizationRequired)))
            }
            throw CatalogRefusal(failure: failure, retryAtMs: retryAtMs)
        }
    }

    /// One page of the list with the validated account, over the instance's
    /// route.
    private func read(_ collection: AbemaCollection, _ grant: AbemaFeedGrant, next: String?) async throws -> Answer {
        guard let url = abemaCollectionUrl(collection: collection, next: next) else { throw AbemaAccountUnanswered() }
        let reply = try await exchange.get(instance, url: url, bearer: grant.account.bearer, timeoutMs: limits.myListMs)
        log(AbemaAccountLog.request(collection == .myList ? .myList : .history, http: reply.status))
        var answer = Answer(status: reply.status)
        switch abemaCollectionResponse(status: reply.status) {
        case .page:
            guard let body = reply.body else { break }
            let page = try? (collection == .myList ? abemaMyList(bodyText: body) : abemaHistory(bodyText: body))
            answer.page = page.flatMap { abemaCollectionEntriesValid(collection: collection, entries: $0.entries) ? $0 : nil }
        case .rateLimited: answer.retryAtMs = abemaRetryAtMs(retryAfter: reply.retryAfter, nowWallMs: clock.wallMs())
        case .accessRequired, .temporary: break
        }
        return answer
    }
}
