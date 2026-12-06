package net.fstab.tachiai.platform.network

import net.fstab.tachiai.core.render
import net.fstab.tachiai.model.ParsedRoute
import net.fstab.tachiai.model.RouteImportCategory
import net.fstab.tachiai.model.RouteImportDetail
import net.fstab.tachiai.model.RouteImportException
import net.fstab.tachiai.model.RouteKind
import net.fstab.tachiai.model.admitRouteImport
import net.fstab.tachiai.model.restoreRoute
import net.fstab.tachiai.model.routeImportFailureText
import net.fstab.tachiai.model.routeImportHelpText
import net.fstab.tachiai.model.routeImportLabelText
import net.fstab.tachiai.model.routeKindTitle

// Only safe metadata belongs here. Configuration and runtime credentials stay
// with the profile/backend, never in summaries or generated diagnostics.
internal class ConnectionKind(val id: String) {
    // The core's title (#991), such as "HTTP CONNECT proxy".
    val title: String by lazy { routeKindTitle(routeKind(id)).render() }
    override fun toString() = id

    companion object {
        val WIREGUARD get() = WireGuardRouteProtocol.kind
        val HTTP_PROXY get() = HttpProxyRouteProtocol.kind
        val SOCKS5 get() = Socks5RouteProtocol.kind
        val OPENVPN get() = OpenVpnRouteProtocol.kind
        val OPENCONNECT get() = OpenConnectRouteProtocol.kind
    }
}

internal interface RouteBackend : AutoCloseable {
    val proxyPort: Int
}

// Purpose is absent only for direct fixtures; a Binder lease requires it.
internal class RouteProxySecurity(val username: String, val password: String, val realm: String, val allowedHosts: String,
    val purpose: RoutePurpose? = null) {
    override fun toString() = "RouteProxySecurity(secrets hidden)"
}

// The native side of one route kind: how its backend starts. Recognizing,
// parsing, admitting and identifying configurations, and their text, are the
// shared model's (#991, core-data-model.md "Saved route profiles").
internal interface RouteProtocol {
    val kind: ConnectionKind
    fun createBackend(profile: ConnectionProfile, security: RouteProxySecurity, preparation: RoutePreparation): RouteBackend
}

internal class RouteProtocols(protocols: List<RouteProtocol>) {
    val protocols = protocols.toList()
    private val byId = this.protocols.associateBy { it.kind.id }

    init {
        check(this.protocols.isNotEmpty() && byId.size == this.protocols.size)
        check(byId.keys.all { Regex("[a-z][a-z0-9-]{0,47}").matches(it) })
    }

    private val offered get() = protocols.map { routeKind(it.kind.id) }

    // The core's text for the registered kinds (#991): the import field's
    // label, the Routes help and a refused import's message.
    val formatLabel get() = routeImportLabelText(offered).render()
    val help get() = routeImportHelpText(offered).render()
    fun failureText(category: RouteImportCategory, detail: RouteImportDetail = RouteImportDetail.GENERAL): String =
        routeImportFailureText(category, detail, offered).render()

    // A new import, with the model's admit rules (WireGuard's routed DNS).
    fun admit(bytes: ByteArray): ConnectionProfile = profile(routeImport { admitRouteImport(bytes, offered) })

    // A stored configuration of a known kind, with parse rules only, so a
    // profile saved before admission tightened stays readable and removable.
    fun restore(id: String, bytes: ByteArray): ConnectionProfile {
        checkNotNull(byId[id])
        return profile(routeImport { restoreRoute(routeKind(id), bytes) })
    }

    // Version 1 records stored no kind: the one kind whose recognizer accepts
    // the text, without admit rules. The model's parsers never report FORMAT,
    // so a FORMAT refusal from a kind means it did not recognize the text.
    fun restoreUnlabelled(bytes: ByteArray): ConnectionProfile {
        val attempts = protocols.map { protocol ->
            runCatching { restore(protocol.kind.id, bytes) }
        }
        val recognized = attempts.filter {
            (it.exceptionOrNull() as? ConnectionImportFailure)?.category != ConnectionImportFailure.Category.FORMAT
        }
        return (recognized.singleOrNull() ?: failConnectionImport(ConnectionImportFailure.Category.FORMAT)).getOrThrow()
    }

    // A route of `kind` the model restored from the inventory, or null for a
    // kind this registry does not run.
    fun stored(kind: RouteKind, route: () -> ParsedRoute): ConnectionProfile? {
        val protocol = byId[routeKindId(kind)] ?: return null
        return ConnectionProfile(route()) { protocol }
    }

    fun validate(profile: ConnectionProfile): ConnectionProfile {
        // A same-ID handler from another registry cannot define this store's
        // format. Reparse with the registered owner before persisting anything.
        check(byId[profile.kind.id] === profile.protocol)
        return restore(profile.kind.id, profile.configuration.toByteArray(Charsets.UTF_8))
    }

    private fun profile(route: ParsedRoute): ConnectionProfile = ConnectionProfile(route) { kind -> checkNotNull(byId[routeKindId(kind)]) }

    // The model's refusal as Android's import failure, with the core's text.
    private inline fun routeImport(block: () -> ParsedRoute): ParsedRoute = try { block() } catch (error: RouteImportException) {
        val refused = error as RouteImportException.Refused
        val category = when (refused.category) {
            RouteImportCategory.SIZE -> ConnectionImportFailure.Category.SIZE
            RouteImportCategory.TEXT -> ConnectionImportFailure.Category.TEXT
            RouteImportCategory.FORMAT, RouteImportCategory.KIND -> ConnectionImportFailure.Category.FORMAT
            RouteImportCategory.OPTION -> ConnectionImportFailure.Category.OPTION
            RouteImportCategory.PEERS -> ConnectionImportFailure.Category.PEERS
            RouteImportCategory.VALUE -> ConnectionImportFailure.Category.VALUE
        }
        throw ConnectionImportFailure(category, failureText(refused.category, refused.detail))
    }
}

internal val routeProtocols = RouteProtocols(listOf(WireGuardRouteProtocol, HttpProxyRouteProtocol, Socks5RouteProtocol, OpenVpnRouteProtocol, OpenConnectRouteProtocol))

internal fun routeKind(id: String): RouteKind = when (id) {
    "wireguard" -> RouteKind.Wireguard
    "http-connect" -> RouteKind.HttpConnect
    "socks5" -> RouteKind.Socks5
    "openvpn" -> RouteKind.Openvpn
    "openconnect" -> RouteKind.Openconnect
    else -> RouteKind.Unsupported(id)
}

private fun routeKindId(kind: RouteKind): String = when (kind) {
    RouteKind.Wireguard -> "wireguard"
    RouteKind.HttpConnect -> "http-connect"
    RouteKind.Socks5 -> "socks5"
    RouteKind.Openvpn -> "openvpn"
    RouteKind.Openconnect -> "openconnect"
    is RouteKind.Unsupported -> kind.token
}

// Sharing/conflict keys are ephemeral digests, never persisted or logged.
internal fun routeConfigurationKey(profile: ConnectionProfile): String = profile.configurationKey

internal fun routeConflictKey(profile: ConnectionProfile): String? = profile.conflictKey

// One registry per playback run. Failed initialization is shared too, and a
// conflicting identity cannot create a second competing backend.
internal class RouteSessionRegistry(private val create: (ConnectionProfile?) -> RouteSession = { RouteSession.create(it) }) {
    private val shared = mutableMapOf<String, Result<RouteSession>>()
    private val conflicts = mutableMapOf<String, String>()

    fun acquire(profile: ConnectionProfile?): RouteSession {
        val key = profile?.let(::routeConfigurationKey) ?: "SYSTEM"
        profile?.let(::routeConflictKey)?.let { conflict ->
            val previous = conflicts.putIfAbsent(conflict, key)
            check(previous == null || previous == key)
        }
        return shared.getOrPut(key) { runCatching { create(profile) } }.getOrThrow()
    }
}
