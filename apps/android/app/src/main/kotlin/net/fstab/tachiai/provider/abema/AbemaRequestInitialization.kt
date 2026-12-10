package net.fstab.tachiai.provider.abema

import net.fstab.tachiai.platform.diagnostics.diagnosticFields
import net.fstab.tachiai.core.DiagnosticKey
import net.fstab.tachiai.core.DiagnosticField
import java.util.UUID
import net.fstab.tachiai.core.abemaCommonPsshHex
import net.fstab.tachiai.core.abemaRequestInitialization

// The manifest's request initialization is read by the shared core (#1375,
// abema_request_initialization): the same declaration, byte, element, depth,
// attribute, hierarchy, scope, cipher and identifier rules, with a bounded,
// non-expanding XML reader.

// Opaque transient initialization only. Never print this object or its fields.
// The explicit diagnostic selects ClearKey; these IDs do not identify a DRM system.
internal class AbemaRequestInitialization internal constructor(kids: List<UUID>) {
    val kids: List<UUID> = java.util.Collections.unmodifiableList(ArrayList(kids))
}

internal enum class AbemaInitializationReason {
    ACCEPTED, NO_DEFAULT_ID, DECLARATION, BYTE_LIMIT, ELEMENT_LIMIT, DEPTH_LIMIT, ATTRIBUTE_LIMIT,
    ROOT_OR_HIERARCHY, PROTECTION_NAMESPACE_OR_SCOPE, SCHEME_OR_CIPHER,
    ID_FORMAT, ZERO_ID, SAME_SCOPE_CONFLICT, ID_LIMIT, XML_MALFORMED,
    PARSER_SETUP_FAILED, PARSER_FAILED,
}

// Only closed categories and saturated structural counts from the visited prefix.
// Never attach initialization objects, identifiers, attributes or exception text.
internal data class AbemaInitializationDiagnostic(
    val reason: AbemaInitializationReason,
    val periods: Int = 0,
    val adaptationSets: Int = 0,
    val protections: Int = 0,
    val defaultIdDeclarations: Int = 0,
    val cencProtections: Int = 0,
    val cbcsProtections: Int = 0,
    val otherProtections: Int = 0,
) {
    fun closedSummary() = "reason=${reason.name} periods=$periods adaptations=$adaptationSets " +
        "protections=$protections defaultIdDeclarations=$defaultIdDeclarations " +
        "cenc=$cencProtections cbcs=$cbcsProtections other=$otherProtections"
    // The same closed fields for the core's diagnostic line (#1320).
    fun closedFields(): List<DiagnosticField> = diagnosticFields(DiagnosticKey.INITIALIZATION to reason,
        DiagnosticKey.PERIODS to periods, DiagnosticKey.ADAPTATIONS to adaptationSets,
        DiagnosticKey.PROTECTIONS to protections, DiagnosticKey.DEFAULT_ID_DECLARATIONS to defaultIdDeclarations,
        DiagnosticKey.CENC to cencProtections, DiagnosticKey.CBCS to cbcsProtections, DiagnosticKey.OTHER to otherProtections)
}

internal fun parseAbemaRequestInitialization(
    mpd: String,
    onDiagnostic: ((AbemaInitializationDiagnostic) -> Unit)? = null,
): AbemaRequestInitialization? {
    val (reason, kids) = try {
        val read = abemaRequestInitialization(mpd)
        val diagnostic = AbemaInitializationDiagnostic(AbemaInitializationReason.valueOf(read.reason.name),
            read.periods, read.adaptationSets, read.protections, read.defaultIdDeclarations,
            read.cencProtections, read.cbcsProtections, read.otherProtections)
        diagnostic to read.kids.map(UUID::fromString)
    } catch (_: Exception) {
        AbemaInitializationDiagnostic(AbemaInitializationReason.PARSER_FAILED) to emptyList()
    }
    // Diagnostic failures cannot change initialization acceptance.
    try { onDiagnostic?.invoke(reason) } catch (_: Exception) { }
    return if (reason.reason == AbemaInitializationReason.ACCEPTED) AbemaRequestInitialization(kids) else null
}

// Standard ISO BMFF version-1 common-system PSSH with zero opaque data bytes.
// No provider PSSH, license field, response transformation or proprietary algorithm.
internal fun commonPssh(kids: List<UUID>): ByteArray {
    val hex = requireNotNull(abemaCommonPsshHex(kids.map(UUID::toString)))
    return ByteArray(hex.length / 2) { hex.substring(it * 2, it * 2 + 2).toInt(16).toByte() }
}
