import TachiaiCore
#if canImport(os)
import os
#endif

/// The account section's lines in the device's log, as Android writes them:
/// how a sign-in ended and how the account stands, as names from fixed lists.
/// The core writes each line, and nothing else goes into one.
enum TwitchAccountLog {
    static func signInFailed(_ failure: TwitchSignInFailure) -> String {
        let (phase, reason) =
            switch failure {
            case .denied: ("DENIED", "NONE")
            case .activationExpired: ("EXPIRED", "NONE")
            case .invalidCode: ("INVALID_CODE", "NONE")
            case .auth(let failure): ("AUTH", name(failure))
            }
        return line(.phase, phase, reason)
    }

    static func account(_ outcome: TwitchSessionOutcome) -> String {
        line(.state, name(outcome.state), outcome.failure.map(name) ?? "NONE")
    }

    static func write(_ line: String) {
        #if canImport(os)
        Logger(subsystem: "net.fstab.tachiai", category: "accounts").notice("\(line, privacy: .public)")
        #endif
    }

    private static func line(_ key: DiagnosticKey, _ value: String, _ failure: String) -> String {
        diagnosticLine(
            tag: .twitchAccount,
            fields: [
                DiagnosticField(key: key, value: .name(value: value)),
                DiagnosticField(key: .failure, value: .name(value: failure)),
            ])
    }

    /// A case's name as Android spells it. Neither enum's cases hold values.
    private static func name(_ failure: TwitchAuthFailure) -> String { spelled("\(failure)") }
    private static func name(_ state: TwitchAccountState) -> String { spelled("\(state)") }

    private static func spelled(_ name: String) -> String {
        name.reduce(into: "") { $0 += ($1.isUppercase ? "_" : "") + $1.uppercased() }
    }
}
