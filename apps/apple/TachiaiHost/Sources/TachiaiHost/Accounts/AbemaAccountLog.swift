import TachiaiCore

/// The ABEMA account section's lines in the device's log, as desktop writes
/// them: each account request's step and HTTP status, and each failure's
/// category, as names from fixed lists. The core writes each line; no
/// account, email, grant, header or URL goes into one.
enum AbemaAccountLog {
    enum Phase: String {
        case profile = "PROFILE"
        case email = "EMAIL"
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

    static func write(_ line: String) { TwitchAccountLog.write(line) }
}
