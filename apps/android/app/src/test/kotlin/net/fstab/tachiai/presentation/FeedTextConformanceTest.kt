package net.fstab.tachiai.presentation

import kotlin.reflect.full.createType
import net.fstab.tachiai.core.ConformanceVectors
import net.fstab.tachiai.core.FeedFailureMessage
import net.fstab.tachiai.core.FeedFailureReason
import net.fstab.tachiai.core.FeedRecoveryAction as CoreRecoveryAction
import net.fstab.tachiai.core.FeedWaitingMessage
import net.fstab.tachiai.core.WaitingRemaining
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

// Android's English for the core's structured feed messages, checked against
// each vector's `text` (conformance/feed) until the shared text catalog
// replaces the platforms' tables.
class FeedTextConformanceTest {
    // Times as tokens; vectors' local day is UTC.
    private object TokenClock : FeedClockText {
        override fun time(epochMs: Long) = "{time:$epochMs}"
        override fun timeWithSeconds(epochMs: Long) = "{timeSeconds:$epochMs}"
        override fun weekday(epochMs: Long) = "{weekday:$epochMs}"
        override fun sameDay(epochMs: Long, nowEpochMs: Long) =
            Math.floorDiv(epochMs, DAY_MS) == Math.floorDiv(nowEpochMs, DAY_MS)
        private const val DAY_MS = 86_400_000L
    }

    private val renderers: Map<String, (Any?) -> String?> = mapOf(
        "feed_failure_message" to { value -> feedFailureText(value as FeedFailureMessage, TokenClock) },
        "feed_waiting_message" to { value -> feedWaitingText(value as FeedWaitingMessage, "{title}", TokenClock) },
        "waiting_remaining" to { value -> waitingRemainingText(value as WaitingRemaining) },
        "feed_recovery_action" to { value -> (value as CoreRecoveryAction?)?.let { FeedRecoveryAction.valueOf(it.name).label } },
    )
    private val types = mapOf(
        "feed_failure_message" to FeedFailureMessage::class.createType(),
        "feed_waiting_message" to FeedWaitingMessage::class.createType(),
        "waiting_remaining" to WaitingRemaining::class.createType(),
        "feed_recovery_action" to CoreRecoveryAction::class.createType(nullable = true),
    )

    @Test fun `every structured feed message renders its pinned English`() {
        val failures = mutableListOf<String>()
        val checked = mutableSetOf<String>()
        for ((file, suite) in ConformanceVectors.suites()) {
            val function = suite.getString("function")
            val render = renderers[function] ?: continue
            checked += function
            val cases = suite.getJSONArray("cases")
            for (index in 0 until cases.length()) {
                val case = cases.getJSONObject(index)
                val where = "${file.name}: ${case.getString("name")}"
                if (!case.has("text")) { failures += "$where: no text"; continue }
                val expected = case.get("text").takeUnless { it == JSONObject.NULL } as String?
                val actual = render(ConformanceVectors.decode(case.opt("expected"), types.getValue(function)))
                if (actual != expected) failures += "$where: expected <$expected>, got <$actual>"
            }
        }
        assertEquals(renderers.keys, checked)
        assertEquals(emptyList<String>(), failures)
    }

    @Test fun `Android's tables name every core reason and action`() {
        assertEquals(FeedFailureReason.entries.map { it.name }, PrototypeFailureReason.entries.map { it.name })
        assertEquals(CoreRecoveryAction.entries.map { it.name }, FeedRecoveryAction.entries.map { it.name })
        assertTrue(PrototypeFailureReason.entries.all { it.message.isNotBlank() })
    }
}
