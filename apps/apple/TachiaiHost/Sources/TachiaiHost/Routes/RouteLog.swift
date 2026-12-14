import TachiaiCore
#if canImport(os)
import os
#endif

/// The routes' lines in the device's log, as Android writes them: an engine's
/// start and end with counts, and what the bridge refused. The core writes
/// each line. None holds a key, credential, host name or address.
public enum RouteLog {
    static func event(_ event: String, leases: Int32? = nil) -> String {
        let leases = leases.map { DiagnosticField(key: .leases, value: .number(value: Int64($0))) }
        return diagnosticEventLine(
            tag: .routeEngine, event: event,
            fields: [DiagnosticField(key: .process, value: .name(value: process))] + (leases.map { [$0] } ?? []))
    }

    /// A request the bridge refused, or a count of the same one repeated.
    public static func refused(
        _ reason: String, host: String, port: Int, count: Int, collapsed: Bool, purpose: RouteHostPurpose
    ) {
        let refusal = routeRefusalLine(
            report: RouteRefusalReport(
                process: process, purpose: purpose, reason: reason, host: host, port: Int64(port), count: Int64(count),
                collapsed: collapsed))
        // The core leaves out the tag that every other line begins with.
        write("TachiaiRouteEngine \(refusal.line)")
    }

    static func write(_ line: String) {
        #if canImport(os)
        Logger(subsystem: "net.fstab.tachiai", category: "routes").notice("\(line, privacy: .public)")
        #endif
    }

    private static let process = "MAIN"
}
