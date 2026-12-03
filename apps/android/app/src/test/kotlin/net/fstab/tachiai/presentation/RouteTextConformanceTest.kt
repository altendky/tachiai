package net.fstab.tachiai.presentation

import kotlin.reflect.full.createType
import net.fstab.tachiai.core.ConformanceVectors
import net.fstab.tachiai.core.FailureRoute
import net.fstab.tachiai.core.RouteNotice
import net.fstab.tachiai.core.RouteStartupStatus
import net.fstab.tachiai.core.RouteStatusLine
import net.fstab.tachiai.platform.network.ProviderStartupPhase
import net.fstab.tachiai.platform.network.ProviderStartupProgress
import net.fstab.tachiai.platform.network.providerStartupStatus
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Test

// Android's English for the core's structured route messages, checked against
// each vector's `text` (conformance/routes). The configuration-change notices
// of 2026-12-03 have no Android text until the Android adapter adopts them.
class RouteTextConformanceTest {
    private fun title(route: FailureRoute?) = route?.toPrototype()?.title

    private fun startupText(status: RouteStartupStatus): String = providerStartupStatus(when (status) {
        RouteStartupStatus.WaitingForRoute -> ProviderStartupProgress(ProviderStartupPhase.IDLE, 0, 0)
        is RouteStartupStatus.Trying ->
            ProviderStartupProgress(ProviderStartupPhase.TRYING, status.ordinal, status.count, title(status.route))
        is RouteStartupStatus.Closing -> ProviderStartupProgress(ProviderStartupPhase.CLEANING, status.ordinal, 0)
        is RouteStartupStatus.Using -> ProviderStartupProgress(ProviderStartupPhase.SELECTED, 0, 0, title(status.route))
        is RouteStartupStatus.UsingSignIn ->
            ProviderStartupProgress(ProviderStartupPhase.HELD_FOR_MUTATION, 0, 0, title(status.route))
        RouteStartupStatus.Cancelled -> ProviderStartupProgress(ProviderStartupPhase.CANCELLED, 0, 0)
        RouteStartupStatus.TimedOut -> ProviderStartupProgress(ProviderStartupPhase.EXPIRED, 0, 0)
        RouteStartupStatus.RoutesChanged -> ProviderStartupProgress(ProviderStartupPhase.REVOKED, 0, 0)
        RouteStartupStatus.CleanupUnconfirmed -> ProviderStartupProgress(ProviderStartupPhase.CLEANUP_UNCONFIRMED, 0, 0)
        RouteStartupStatus.AllFailed -> ProviderStartupProgress(ProviderStartupPhase.FAILED, 0, 0, exhausted = true)
        RouteStartupStatus.Stopped -> ProviderStartupProgress(ProviderStartupPhase.FAILED, 0, 0)
    })

    private fun statusText(line: RouteStatusLine?): String? = when (line) {
        null -> feedRouteLabel(null, switching = false, exhausted = false)
        is RouteStatusLine.Trying -> feedRouteLabel(null, switching = false, exhausted = false, trying = title(line.route))
        RouteStatusLine.Switching -> feedRouteLabel(null, switching = true, exhausted = false)
        is RouteStatusLine.Route -> feedRouteLabel(title(line.route), switching = false, exhausted = false)
        RouteStatusLine.NoneWorking -> feedRouteLabel(null, switching = false, exhausted = true)
    }

    // Null: no Android text yet (R12's notices).
    private fun noticeText(notice: RouteNotice): String? = when (notice) {
        is RouteNotice.Trying -> routeSwitchMessage(title(notice.from), title(notice.trying))
        is RouteNotice.NowUsing -> routeSwitchNotice(title(notice.route)!!)
        is RouteNotice.RouteChanged, is RouteNotice.RouteRemoved -> null
    }

    private val renderers: Map<String, Pair<kotlin.reflect.KType, (Any?) -> String?>> = mapOf(
        "route_startup_status" to (RouteStartupStatus::class.createType() to { value -> startupText(value as RouteStartupStatus) }),
        "route_status_line" to (RouteStatusLine::class.createType(nullable = true) to { value -> statusText(value as RouteStatusLine?) }),
        "route_pane_notice" to (RouteNotice::class.createType() to { value -> noticeText(value as RouteNotice) }),
    )

    @Test fun `every structured route message renders its pinned English`() {
        val failures = mutableListOf<String>()
        val checked = mutableSetOf<String>()
        var pending = 0
        for ((file, suite) in ConformanceVectors.suites()) {
            val function = suite.getString("function")
            val (type, render) = renderers[function] ?: continue
            checked += function
            val cases = suite.getJSONArray("cases")
            for (index in 0 until cases.length()) {
                val case = cases.getJSONObject(index)
                val where = "${file.name}: ${case.getString("name")}"
                if (!case.has("text")) { failures += "$where: no text"; continue }
                val expected = case.get("text").takeUnless { it == JSONObject.NULL } as String?
                val value = ConformanceVectors.decode(case.opt("expected"), type)
                if (value is RouteNotice.RouteChanged || value is RouteNotice.RouteRemoved) { pending++; continue }
                val actual = render(value)
                if (actual != expected) failures += "$where: expected <$expected>, got <$actual>"
            }
        }
        assertEquals(renderers.keys, checked)
        assertEquals(emptyList<String>(), failures)
        // The approved R12 wordings wait for the Android adapter.
        assertEquals(3, pending)
    }

    @Test fun `the now-using notice names the new route`() {
        assertEquals("Now using Tokyo 2", noticeText(RouteNotice.NowUsing(FailureRoute.Imported("Tokyo 2"))))
        assertEquals("Now using System network", noticeText(RouteNotice.NowUsing(FailureRoute.SystemNetwork)))
    }
}
