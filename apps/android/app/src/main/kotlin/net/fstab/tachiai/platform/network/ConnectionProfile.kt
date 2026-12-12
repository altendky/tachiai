package net.fstab.tachiai.platform.network

import java.io.InputStream
import java.io.ByteArrayOutputStream
import java.security.MessageDigest
import net.fstab.tachiai.model.OpenConnectRouteParts
import net.fstab.tachiai.model.ParsedRoute
import net.fstab.tachiai.model.ParsedRouteInfo
import net.fstab.tachiai.model.RouteImportCategory
import net.fstab.tachiai.model.RouteKind
import net.fstab.tachiai.model.openconnectRouteParts
import net.fstab.tachiai.model.parsedRouteInfo
import net.fstab.tachiai.model.revealOpenconnectKey
import net.fstab.tachiai.model.revealRouteConfiguration
import net.fstab.tachiai.model.revealRouteTransport
import net.fstab.tachiai.presentation.MODEL_LIMITS
import net.fstab.tachiai.presentation.validModelText

// The model's route import limit, in UTF-8 bytes.
internal val CONNECTION_IMPORT_LIMIT: Int = MODEL_LIMITS.routeImportLimit.toInt()

// Not a data class: generated diagnostics/copy/component methods must not expose secrets.
internal class ConnectionProfile private constructor(
    internal val protocol: RouteProtocol,
    val endpoint: String,
    internal val configuration: String,
    // The model's parsed route; null only for test fixtures.
    internal val route: ParsedRoute?,
    private val info: ParsedRouteInfo?,
) {
    private constructor(protocol: RouteProtocol, route: ParsedRoute, info: ParsedRouteInfo) :
        this(protocol, info.endpoint, revealRouteConfiguration(route), route, info)

    // A configuration the shared model parsed, admitted or restored, run by
    // the protocol registered for its kind.
    internal constructor(route: ParsedRoute, protocol: (RouteKind) -> RouteProtocol) :
        this(route, parsedRouteInfo(route), protocol)
    private constructor(route: ParsedRoute, info: ParsedRouteInfo, protocol: (RouteKind) -> RouteProtocol) :
        this(protocol(info.kind), route, info)

    // Test fixtures for backend handling only: never stored, keyed by their text.
    internal constructor(protocol: RouteProtocol, endpoint: String, configuration: String) :
        this(protocol, endpoint, configuration, null, null)

    val kind get() = protocol.kind
    internal val configurationKey: String get() = info?.configurationKey ?: routeDigest(kind.id + ":" + configuration)
    internal val conflictKey: String? get() = info?.conflictKey
    // A non-secret key the user can match against the provider's list, such
    // as a WireGuard public key derived from the stored private key.
    val publicKey: String? get() = info?.publicKey
    // The canonical values its native transport runs with (#1499): the model
    // parses the stored text when the route is used, and the transport has no
    // parser of its own. Throws where the transport refuses a stored route.
    internal fun transport(): String = revealRouteTransport(checkNotNull(route))
    // An OpenConnect route's server, bootstrap address, certificates and key
    // for its native route; null for other kinds and fixtures.
    internal fun openConnectParts(): Pair<OpenConnectRouteParts, String>? {
        val route = route ?: return null
        val parts = openconnectRouteParts(route) ?: return null
        return parts to checkNotNull(revealOpenconnectKey(route))
    }
    override fun toString() = "ConnectionProfile(${kind.id}, secrets hidden)"
}

internal fun routeDigest(value: String) = MessageDigest.getInstance("SHA-256")
    .digest(value.toByteArray(Charsets.UTF_8)).joinToString("") { "%02x".format(it) }

// Handlers may supply a fixed, credential-free explanation. Never interpolate
// imported text, underlying parser exceptions or credentials into this message.
internal class ConnectionImportFailure(val category: Category, message: String = category.message) : Exception(message) {
    // Each model category's message is the core's (#991); SOURCE, for
    // content-URI file sources, is Android's own.
    enum class Category(private val model: RouteImportCategory?) {
        SIZE(RouteImportCategory.SIZE),
        TEXT(RouteImportCategory.TEXT),
        FORMAT(RouteImportCategory.FORMAT),
        OPTION(RouteImportCategory.OPTION),
        PEERS(RouteImportCategory.PEERS),
        VALUE(RouteImportCategory.VALUE),
        SOURCE(null);

        val message get() = model?.let(routeProtocols::failureText)
            ?: "This file source needs Android 11 or newer. Use a local downloaded file or paste the configuration."
    }
}

internal fun failConnectionImport(category: ConnectionImportFailure.Category): Nothing = throw ConnectionImportFailure(category)

internal fun readConnectionImport(input: InputStream): ByteArray {
    val output = ByteArrayOutputStream()
    val buffer = ByteArray(1024)
    while (true) {
        val count = input.read(buffer)
        if (count < 0) return output.toByteArray()
        if (output.size() + count > CONNECTION_IMPORT_LIMIT) failConnectionImport(ConnectionImportFailure.Category.SIZE)
        output.write(buffer, 0, count)
    }
}

internal fun parseConnectionProfile(bytes: ByteArray): ConnectionProfile = routeProtocols.admit(bytes)

// The model's text rule at its route name limit.
internal fun validConnectionName(value: String): Boolean = validModelText(value, MODEL_LIMITS.maxRouteName)
