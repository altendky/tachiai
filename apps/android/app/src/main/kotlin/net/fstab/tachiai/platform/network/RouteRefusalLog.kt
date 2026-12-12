package net.fstab.tachiai.platform.network

import net.fstab.tachiai.core.DiagnosticTag
import net.fstab.tachiai.core.RouteConnectAnswer
import net.fstab.tachiai.core.RouteRefusalLine
import net.fstab.tachiai.core.RouteRefusalReport
import net.fstab.tachiai.core.routeConnectAnswer
import net.fstab.tachiai.core.routeRefusalLine as coreRouteRefusalLine
import net.fstab.tachiai.platform.diagnostics.logTag

// One line per route refusal, or per periodic summary of identical repeats:
// the shared core's route_refusal_line (#1500). The bridge passes only a
// validated host name or IP literal and port; the core checks the host again
// so no path, query, header or credential can reach the log, and names only
// its closed class (#1342). AUTH_CHALLENGE, the 407 to a CONNECT without
// credentials that WebView answers as an ordinary proxy challenge, is
// information; every other refusal is a warning.
internal fun routeRefusal(process: String, purpose: RoutePurpose?, reason: String, host: String,
    port: Long, count: Long, collapsed: Boolean): RouteRefusalLine =
    coreRouteRefusalLine(RouteRefusalReport(process, purpose, reason, host, port, count, collapsed))

internal fun routeRefusalLine(process: String, purpose: RoutePurpose?, reason: String, host: String,
    port: Long, count: Long, collapsed: Boolean): String =
    routeRefusal(process, purpose, reason, host, port, count, collapsed).line

// Receives the Go bridge's refusal callbacks for one route. A logging failure
// must never propagate back into the bridge.
internal class RouteRefusalLog(private val purpose: RoutePurpose?,
    private val warn: (String) -> Unit = { line -> android.util.Log.w(DiagnosticTag.ROUTE_ENGINE.logTag, line) },
    private val info: (String) -> Unit = { line -> android.util.Log.i(DiagnosticTag.ROUTE_ENGINE.logTag, line) },
    private val process: () -> String = { RouteEngineOwner.role },
) : routebridge.RefusalListener {
    override fun refused(reason: String, host: String, port: Long, count: Long, collapsed: Boolean) {
        try {
            val refusal = routeRefusal(process(), purpose, reason, host, port, count, collapsed)
            if (refusal.warning) warn(refusal.line) else info(refusal.line)
        } catch (_: Throwable) { }
    }
    override fun toString() = "RouteRefusalLog(secrets hidden)"
}

// Our own loopback route answered CONNECT with 400 (malformed) or 403 (host
// or port refused); the bridge logs the cause. The shared core's rule.
internal fun isRouteConnectRefusal(error: Throwable): Boolean =
    routeConnectStatus(error)?.let(::routeConnectAnswer) == RouteConnectAnswer.REFUSED

// Our own loopback route answered CONNECT with 502: the route's dial toward
// the provider host failed (a dead or refusing proxy, VPN or network), before
// any provider answer (#271). The shared core's rule.
internal fun isRouteConnectUnavailable(error: Throwable): Boolean =
    routeConnectStatus(error)?.let(::routeConnectAnswer) == RouteConnectAnswer.UNAVAILABLE
