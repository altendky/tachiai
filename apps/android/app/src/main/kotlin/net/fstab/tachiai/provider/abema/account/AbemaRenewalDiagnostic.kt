package net.fstab.tachiai.provider.abema.account

import net.fstab.tachiai.platform.diagnostics.logTag
import net.fstab.tachiai.platform.diagnostics.diagnosticEventMessage
import net.fstab.tachiai.core.AbemaDeviceRenewal
import net.fstab.tachiai.core.DiagnosticTag
import net.fstab.tachiai.core.DiagnosticField
import net.fstab.tachiai.core.DiagnosticKey
import net.fstab.tachiai.platform.diagnostics.diagnosticFields
import net.fstab.tachiai.platform.network.ProviderStartupCleanupAdmission
import net.fstab.tachiai.platform.network.ProviderTransportEvidence
import net.fstab.tachiai.platform.network.ProviderTransportFailure
import net.fstab.tachiai.platform.network.ProviderTransportPhase

// RAM-only evidence, never authority or persistent diagnostics. Every field is
// a closed category; no exception, URL, identity, nonce or grant can be retained.
internal data class AbemaRenewalDiagnostic(
    val phase: Phase = Phase.NONE,
    val reason: Reason = Reason.NONE,
    val progress: Progress = Progress.NONE,
    val region: AbemaApprovalRegionFailure? = null,
    val account: AbemaAccountFailure? = null,
    val transport: ProviderTransportFailure? = null,
    val transportPhase: ProviderTransportPhase? = null,
    val transportCancelled: Boolean = false,
    val startup: ProviderStartupCleanupAdmission? = null,
    val cleanup: Cleanup = Cleanup.UNOBSERVED,
) {
    enum class Phase { NONE, ADMISSION, STARTUP_CLEANUP, BROWSER_BIND, BROWSER_START, ROUTE, PROXY, PAGE,
        REGION, CANDIDATE, PROFILE, EMAIL, ADOPTION, LIFETIME, OPERATION, CLEANUP,
        // A device session's renewal request and its answer (#1989).
        DEVICE_RENEWAL }
    // OWNER_CHECK_FAILED: the owner could not be re-read (#635 step 3), as
    // distinct from OWNER_CHANGED, a re-read owner that no longer matches.
    enum class Reason { NONE, REFUSED, OWNER_CHANGED, OWNER_CHECK_FAILED, CLOCK_REFUSED, DEADLINE, EXCEPTION, CANCELLED,
        BIND_REFUSED, BROKER_LOST, ROUTE_PREPARATION, PROXY_REFUSED, NAVIGATION_REFUSED,
        NETWORK_ERROR, HTTP_ERROR, TLS_REFUSED, REGION_REJECTED, REGION_FAILURE, RENDERER_GONE,
        CANDIDATE_MISSING, CANDIDATE_INVALID, PROFILE_REJECTED, PROFILE_INCONCLUSIVE, IDENTITY_MISMATCH,
        EMAIL_UNREGISTERED, EMAIL_REJECTED, EMAIL_INCONCLUSIVE, ACCOUNT_DIFFERENT,
        CANDIDATE_NOT_EXTENDING, ADOPTION_REFUSED, ACCOUNT_FAILURE, CLEANUP_REFUSED,
        // A device session's renewal answer (#1989, the core's AbemaDeviceRenewal);
        // DEVICE_SESSION_DELETED: renewed, but the answer deleted the session cookie.
        DEVICE_SIGNED_OUT, DEVICE_SESSION_DELETED, DEVICE_TEMPORARY, DEVICE_REFUSED }
    enum class Progress { NONE, STARTED, STARTUP_READY, BROWSER_BOUND, ROUTE_APPLIED, PAGE_STARTED,
        PAGE_COMMITTED, REGION_ALLOWED, CANDIDATE_CAPTURED, CANDIDATE_DELIVERED,
        PROFILE_VERIFIED, EMAIL_VERIFIED, ADOPTED,
        // A device session's renewal answered with a new bearer, then saved (#1989).
        DEVICE_RENEWED, DEVICE_SAVED }
    enum class Cleanup { UNOBSERVED, CONFIRMED, UNCONFIRMED }
    init {
        require((phase == Phase.NONE) == (reason == Reason.NONE))
        require((transport == null) == (transportPhase == null))
        require(transport != null || !transportCancelled)
        require(reason != Reason.NONE || region == null && account == null && transport == null && startup == null)
    }

    // The device session's renewal answer this renewal ended on (#1989), for
    // the shared core's retry rule (abema_device_renewal_retryable).
    val deviceRenewal: AbemaDeviceRenewal? get() = if (phase != Phase.DEVICE_RENEWAL) null else when (reason) {
        Reason.DEVICE_SIGNED_OUT, Reason.DEVICE_SESSION_DELETED -> AbemaDeviceRenewal.SIGNED_OUT
        Reason.DEVICE_TEMPORARY -> AbemaDeviceRenewal.TEMPORARY
        Reason.DEVICE_REFUSED -> AbemaDeviceRenewal.REFUSED
        else -> null
    }

    fun fields(): Map<String, Any> = mapOf(
        "diagnosticPhase" to phase.name, "diagnosticReason" to reason.name, "diagnosticProgress" to progress.name,
        "diagnosticRegion" to (region?.name ?: "NONE"), "diagnosticAccount" to (account?.name ?: "NONE"),
        "diagnosticTransport" to (transport?.name ?: "NONE"), "diagnosticTransportPhase" to (transportPhase?.name ?: "NONE"),
        "diagnosticTransportCancelled" to transportCancelled, "diagnosticStartup" to (startup?.name ?: "NONE"),
        "diagnosticCleanup" to cleanup.name)

    // The same closed fields for the core's diagnostic line (#1316), in the
    // same order: enum names and a Boolean only.
    fun diagnosticFields(): List<DiagnosticField> = fields().let { fields ->
        diagnosticFields(DiagnosticKey.PHASE to fields["diagnosticPhase"], DiagnosticKey.REASON to fields["diagnosticReason"],
            DiagnosticKey.PROGRESS to fields["diagnosticProgress"], DiagnosticKey.REGION to fields["diagnosticRegion"],
            DiagnosticKey.ACCOUNT to fields["diagnosticAccount"], DiagnosticKey.TRANSPORT to fields["diagnosticTransport"],
            DiagnosticKey.TRANSPORT_PHASE to fields["diagnosticTransportPhase"],
            DiagnosticKey.TRANSPORT_CANCELLED to fields["diagnosticTransportCancelled"],
            DiagnosticKey.STARTUP to fields["diagnosticStartup"], DiagnosticKey.CLEANUP to fields["diagnosticCleanup"])
    }

    companion object {
        val keys = AbemaRenewalDiagnostic().fields().keys
        private inline fun <reified T : Enum<T>> value(fields: Map<String, Any?>, key: String): T =
            enumValues<T>().single { it.name == fields[key] }
        private inline fun <reified T : Enum<T>> optional(fields: Map<String, Any?>, key: String): T? =
            if (fields[key] == "NONE") null else value<T>(fields, key)
        fun decode(fields: Map<String, Any?>): AbemaRenewalDiagnostic? = runCatching {
            if (fields.keys != keys || fields.any { (key, value) ->
                if (key == "diagnosticTransportCancelled") value !is Boolean else value !is String }) return null
            AbemaRenewalDiagnostic(value(fields, "diagnosticPhase"), value(fields, "diagnosticReason"),
                value(fields, "diagnosticProgress"), optional(fields, "diagnosticRegion"), optional(fields, "diagnosticAccount"),
                optional(fields, "diagnosticTransport"), optional(fields, "diagnosticTransportPhase"),
                fields.getValue("diagnosticTransportCancelled") as Boolean, optional(fields, "diagnosticStartup"),
                value(fields, "diagnosticCleanup"))
        }.getOrNull()
    }
}

// First decisive refusal and its preceding progress are sticky. Cleanup is an
// independent monotone verdict. Freezing retires late callbacks permanently.
internal class AbemaRenewalDiagnostics {
    private var value = AbemaRenewalDiagnostic()
    private var frozen = false
    private var causeRetired = false
    @Synchronized fun snapshot() = value
    @Synchronized fun freeze(): AbemaRenewalDiagnostic { frozen = true; return value }
    @Synchronized fun retireCause() { causeRetired = true }
    @Synchronized fun progress(progress: AbemaRenewalDiagnostic.Progress) {
        if (!frozen && !causeRetired && value.reason == AbemaRenewalDiagnostic.Reason.NONE) value = value.copy(progress = progress)
    }
    @Synchronized fun refuse(phase: AbemaRenewalDiagnostic.Phase, reason: AbemaRenewalDiagnostic.Reason,
        region: AbemaApprovalRegionFailure? = null, account: AbemaAccountFailure? = null,
        transport: ProviderTransportEvidence? = null, startup: ProviderStartupCleanupAdmission? = null) {
        require(phase != AbemaRenewalDiagnostic.Phase.NONE && reason != AbemaRenewalDiagnostic.Reason.NONE)
        if (!frozen && !causeRetired && value.reason == AbemaRenewalDiagnostic.Reason.NONE) value = value.copy(phase = phase, reason = reason,
            region = region, account = account, transport = transport?.failure, transportPhase = transport?.phase,
            transportCancelled = transport?.localCancellationRequested ?: false, startup = startup)
    }
    @Synchronized fun cleanup(confirmed: Boolean) {
        if (!frozen && value.cleanup != AbemaRenewalDiagnostic.Cleanup.UNCONFIRMED)
            value = value.copy(cleanup = if (confirmed) AbemaRenewalDiagnostic.Cleanup.CONFIRMED else AbemaRenewalDiagnostic.Cleanup.UNCONFIRMED)
    }
    @Synchronized fun absorb(incoming: AbemaRenewalDiagnostic) {
        if (frozen) return
        val cleanup = value.cleanup
        if (!causeRetired && value.reason == AbemaRenewalDiagnostic.Reason.NONE &&
            (incoming.reason != AbemaRenewalDiagnostic.Reason.NONE || incoming.progress != AbemaRenewalDiagnostic.Progress.NONE))
            value = incoming.copy(cleanup = cleanup, progress = incoming.progress.takeUnless { it == AbemaRenewalDiagnostic.Progress.NONE } ?: value.progress)
        if (incoming.cleanup != AbemaRenewalDiagnostic.Cleanup.UNOBSERVED)
            cleanup(incoming.cleanup == AbemaRenewalDiagnostic.Cleanup.CONFIRMED)
    }
}

// TachiaiAbemaRenewal's lines (#1320): a bare event, then closed fields.
internal fun abemaRenewalLine(event: String, fields: List<DiagnosticField>): String =
    diagnosticEventMessage(DiagnosticTag.ABEMA_RENEWAL, event, fields)

internal fun abemaRenewalLine(event: String, vararg entries: Pair<DiagnosticKey, Any?>): String =
    diagnosticEventMessage(DiagnosticTag.ABEMA_RENEWAL, event, *entries)

internal fun logAbemaRenewal(message: String) {
    runCatching { android.util.Log.i(DiagnosticTag.ABEMA_RENEWAL.logTag, message) }
}

// Why an owner re-check refuses work (#635 step 3): null while the owner still
// matches, OWNER_CHANGED for a re-read owner that differs, OWNER_CHECK_FAILED
// when the owner could not be re-read at all.
internal fun abemaOwnerMismatch(sameOwner: () -> Boolean): AbemaRenewalDiagnostic.Reason? =
    try { if (sameOwner()) null else AbemaRenewalDiagnostic.Reason.OWNER_CHANGED }
    catch (_: Throwable) { AbemaRenewalDiagnostic.Reason.OWNER_CHECK_FAILED }
