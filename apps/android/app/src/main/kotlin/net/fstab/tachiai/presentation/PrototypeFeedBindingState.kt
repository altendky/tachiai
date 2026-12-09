package net.fstab.tachiai.presentation

import net.fstab.tachiai.core.PickerLegacyChoice
import net.fstab.tachiai.core.pickerLegacyChoiceDecode
import net.fstab.tachiai.core.pickerLegacyChoiceEncode

// Save only public catalogue identity and a local instance UUID. Decoding is
// independent of the registry: stale or wrong-provider IDs must remain explicit
// until resolve rejects them, rather than silently selecting another account.
// The core's former feed-choice string, <SOURCE>|<instance>.
internal fun encodePrototypeFeedChoice(choice: PrototypeFeedChoice?): String? =
    choice?.let { pickerLegacyChoiceEncode(PickerLegacyChoice(it.source.name, it.instanceId)) }

internal fun decodePrototypeFeedChoice(encoded: String?): PrototypeFeedChoice? =
    encoded?.takeIf(::wellFormedUtf16)?.let(::pickerLegacyChoiceDecode)?.let {
        PrototypeFeedChoice(PrototypeSource.valueOf(it.source), it.instance)
    }

internal fun prototypeFeedAssignments(selection: PrototypeSelection): PrototypeFeedAssignments =
    PrototypeFeedAssignments(selection.feeds[0], selection.feeds[1])

// A missing saved-state marker denotes a fresh picker. Once saved state exists,
// absent, malformed or unchecked slots stay unassigned and cannot reach playback.
internal fun restorePrototypeFeedAssignments(savedStatePresent: Boolean, encodedA: String?, encodedB: String?): PrototypeFeedAssignments =
    if (savedStatePresent) PrototypeFeedAssignments(decodePrototypeFeedChoice(encodedA), decodePrototypeFeedChoice(encodedB))
    else prototypeFeedAssignments(PrototypeSelection())
