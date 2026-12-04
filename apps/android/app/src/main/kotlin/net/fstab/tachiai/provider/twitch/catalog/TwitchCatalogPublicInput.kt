package net.fstab.tachiai.provider.twitch.catalog

import net.fstab.tachiai.model.LinkException
import net.fstab.tachiai.model.TwitchInput
import net.fstab.tachiai.model.parseTwitchInput
import net.fstab.tachiai.presentation.wellFormedUtf16

internal fun validTwitchCatalogId(value: String) = value.matches(Regex("[1-9][0-9]{0,31}"))
internal fun validTwitchCatalogLogin(value: String) = value.matches(Regex("[a-z0-9_]{1,64}"))
internal fun validTwitchCatalogCursor(value: String) = value.length in 1..2048 &&
    value.none { it.isISOControl() || Character.getType(it) == Character.FORMAT.toInt() }

internal sealed interface TwitchCatalogPublicInput {
    class BroadcasterId(val id: String) : TwitchCatalogPublicInput {
        init { require(validTwitchCatalogId(id)) }
        override fun toString() = "TwitchCatalogPublicInput.BroadcasterId(redacted)"
    }
    class Login(val login: String) : TwitchCatalogPublicInput {
        init { require(validTwitchCatalogLogin(login)) }
        override fun toString() = "TwitchCatalogPublicInput.Login(redacted)"
    }
    class VideoId(val id: String) : TwitchCatalogPublicInput {
        init { require(validTwitchCatalogId(id)) }
        override fun toString() = "TwitchCatalogPublicInput.VideoId(redacted)"
    }
}

// URLs are input aliases only. A Login must be verified with Get Users before
// canonical Add; neither a current URL nor a recycled login is an account ID.
// The input rules are the shared model's (#991, core-data-model.md "Public links").
internal fun parseTwitchCatalogPublicInput(input: String): TwitchCatalogPublicInput {
    fun invalid(): Nothing = throw TwitchHelixException(TwitchHelixFailure.INVALID_INPUT)
    if (!wellFormedUtf16(input)) invalid()
    return when (val parsed = try { parseTwitchInput(input) } catch (_: LinkException) { invalid() }) {
        is TwitchInput.BroadcasterId -> TwitchCatalogPublicInput.BroadcasterId(parsed.id)
        is TwitchInput.Login -> TwitchCatalogPublicInput.Login(parsed.login)
        is TwitchInput.VideoId -> TwitchCatalogPublicInput.VideoId(parsed.id)
    }
}
