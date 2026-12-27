import TachiaiCore

/// The ABEMA account section's lines in the device's log, as desktop writes
/// them: each account request's step and HTTP status, and each failure's
/// category, as names from fixed lists. The core writes each line; no
/// account, email, grant, header or URL goes into one.
enum AbemaAccountLog {
    enum Phase: String {
        case profile = "PROFILE"
        case email = "EMAIL"
        /// A page of the account's lists (#1838), in Debug builds only.
        case myList = "MY_LIST"
        case history = "HISTORY"
    }

    static func request(_ phase: Phase, http: Int32) -> String {
        diagnosticLine(
            tag: .abemaAccount,
            fields: [
                DiagnosticField(key: .phase, value: .name(value: phase.rawValue)),
                DiagnosticField(key: .http, value: .number(value: Int64(http))),
            ])
    }

    static func failed(_ progress: AbemaAccountProgress, _ failure: AbemaAccountFailure) -> String {
        diagnosticLine(
            tag: .abemaAccount,
            fields: [
                DiagnosticField(key: .state, value: .name(value: "\(progress)")),
                DiagnosticField(key: .outcome, value: .name(value: "FAILED")),
                DiagnosticField(key: .failure, value: .name(value: "\(failure)")),
            ])
    }

    /// What the sign-in page did, by one of `AbemaSignInStep`'s names.
    static func signIn(_ event: String) -> String {
        diagnosticLine(tag: .abemaAccount, fields: [DiagnosticField(key: .event, value: .name(value: event))])
    }

    /// A sign-in the user started ended with nothing saved: the core's
    /// `event=ENDED_UNSAVED` (#1937), as Android and desktop write it.
    static func endedUnsaved() -> String {
        diagnosticLine(tag: .abemaAccount, fields: abemaSignInEndedUnsavedFields())
    }

    /// A renewal's step, by a fixed name (`TachiaiAbemaRenewal EVENT …`, as
    /// Android's renewal lines): never a grant, URL or account.
    static func renewal(_ event: String, _ fields: [DiagnosticField] = []) -> String {
        diagnosticEventLine(tag: .abemaRenewal, event: event, fields: fields)
    }

    /// A renewal's account request and its HTTP status.
    static func renewalCheck(http: Int32) -> String {
        diagnosticLine(
            tag: .abemaRenewal,
            fields: [
                DiagnosticField(key: .phase, value: .name(value: "RENEWAL_CHECK")),
                DiagnosticField(key: .http, value: .number(value: Int64(http))),
            ])
    }

    static func write(_ line: String) { TwitchAccountLog.write(line) }
}
