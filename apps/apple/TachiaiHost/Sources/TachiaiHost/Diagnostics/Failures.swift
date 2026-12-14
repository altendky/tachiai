import Foundation
import TachiaiCore
#if canImport(os)
import os
#endif

/// Adds to the failure journal what fails outside the feeds: an account, a
/// list, the saved settings or a route (Android's `FailureReporter` without a
/// slot). An operation the user or the app stopped is no failure, and is not
/// reported.
public struct Failures: Sendable {
    /// Reports nothing.
    static let none = Failures(nil)

    private let journals: Journals?
    /// Ties one page's failures together; made up for the page alone.
    private let session = Journals.newId()

    public init(_ journals: Journals) { self.init(.some(journals)) }

    private init(_ journals: Journals?) { self.journals = journals }

    /// The same journal, for another page.
    func separate() -> Failures { Failures(journals) }

    func report(_ stage: FailureJournalStage, _ category: FailureJournalCategory = .none, cause: FailureJournalCategory? = nil) {
        let now = Int64(Date().timeIntervalSince1970 * 1000)
        journals?.add(
            FailureJournalObservation(
                timestampMs: min(max(now, 0), failureJournalLimits().timestampMs), sessionId: session, stage: stage, slot: .none,
                thread: .worker, blocked: false,
                failure: FailureJournalFailure(category: category, causes: cause.map { [$0] } ?? [], frames: []), reason: nil))
    }

    /// The saved settings could not be read or written.
    func report(_ stage: FailureJournalStage, settings error: any Error) { report(stage, FailureJournalCategory(settings: error)) }

    /// A request to Twitch that it did not answer.
    func report(_ stage: FailureJournalStage, twitch transport: TransportRecord?) {
        report(stage, .twitch(transport), cause: transport.map { failureJournalTransportCategory(transport: $0) })
    }
}

extension FailureJournalCategory {
    /// How a request to Twitch went unanswered.
    static func twitch(_ transport: TransportRecord?) -> FailureJournalCategory {
        failureJournalTwitchNetworkCategory(failure: twitchNetworkFailure(transport: transport?.failure))
    }

    /// Why ABEMA's page did not open: its code could not be fetched, or was
    /// not the code the app knows.
    static func abemaPage(_ error: any Error) -> FailureJournalCategory {
        (error as? AbemaUnanswered)?.transport.map { failureJournalTransportCategory(transport: $0) } ?? .other
    }

    /// The app's own errors, as Android's journal names its exceptions.
    fileprivate init(settings error: any Error) {
        self =
            switch error as? RecordError {
            case .fileUnavailable: .io
            case .keyMissing, .keyUnavailable: .security
            case .tooLarge: .illegalArgument
            case .unreadable: .illegalState
            case nil: .other
            }
    }
}

/// ABEMA's lines in the device's log, as Android writes them: how a list's
/// read ended, and where an episode's preparation stood. The core writes each
/// line, of names and numbers alone.
enum AbemaLog {
    static func write(_ line: String) {
        #if canImport(os)
        Logger(subsystem: "net.fstab.tachiai", category: "abema").notice("\(line, privacy: .public)")
        #endif
    }
}
