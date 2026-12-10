package net.fstab.tachiai.provider.abema

import java.util.UUID
import net.fstab.tachiai.core.AbemaManifestTransitions
import net.fstab.tachiai.core.abemaManifestDeclaresNoProtection as coreDeclaresNoProtection
import net.fstab.tachiai.core.abemaManifestTransition
import net.fstab.tachiai.core.abemaManifestTransitions

internal enum class AbemaManifestTransitionVerdict {
    INITIAL_PROTECTED, SAME_PROTECTION, NO_DECLARATIONS,
    XML_REFUSED, PROTECTION_REFUSED, ID_SET_CHANGED, PROTECTED_START_REQUIRED,
}

// Whole-document comparison only. No identifiers, signature values or XML leave
// this transient policy. Absence of declarations is not evidence of clear samples.
// The rules and the protection baseline they keep are the shared core's
// (#1375, abema_manifest_transition).
internal class AbemaManifestTransitionPolicy(expectedKids: List<UUID>) {
    private var transitions: AbemaManifestTransitions =
        requireNotNull(abemaManifestTransitions(expectedKids.map(UUID::toString)))
    var verdict = AbemaManifestTransitionVerdict.PROTECTED_START_REQUIRED
        private set
    val requiresDeclarationFreeModel: Boolean
        get() = verdict == AbemaManifestTransitionVerdict.NO_DECLARATIONS

    fun accepts(body: String): Boolean {
        val step = try { abemaManifestTransition(transitions, body) } catch (_: Exception) {
            verdict = AbemaManifestTransitionVerdict.XML_REFUSED
            return false
        }
        transitions = step.transitions
        verdict = AbemaManifestTransitionVerdict.valueOf(step.transitions.verdict.name)
        return step.accepted
    }
}

// True only when the same non-expanding audit finds no protection element,
// default/key ID, CENC-namespace or DRM-init marker anywhere. Like the policy
// above, this classifies declarations, not samples; it admits nothing (#557).
internal fun abemaManifestDeclaresNoProtection(body: String): Boolean =
    try { coreDeclaresNoProtection(body) } catch (_: Exception) { false }
