package net.fstab.tachiai.provider.twitch.catalog

import java.nio.charset.CharacterCodingException
import net.fstab.tachiai.core.twitchPublicIdValid
import net.fstab.tachiai.core.twitchPublicLoginValid
import net.fstab.tachiai.model.LinkException
import net.fstab.tachiai.model.TwitchInput
import net.fstab.tachiai.model.parseTwitchInput
import net.fstab.tachiai.presentation.wellFormedUtf16

// The shared core's public ID and login rules (#1372); text it cannot read
// (an unpaired surrogate) is refused.
internal fun validTwitchCatalogId(value: String) =
    try { twitchPublicIdValid(value) } catch (_: CharacterCodingException) { false }
internal fun validTwitchCatalogLogin(value: String) =
    try { twitchPublicLoginValid(value) } catch (_: CharacterCodingException) { false }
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
