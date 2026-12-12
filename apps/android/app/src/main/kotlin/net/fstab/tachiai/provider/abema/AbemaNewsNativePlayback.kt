package net.fstab.tachiai.provider.abema

import java.net.URI
import java.util.UUID

// Transient source/standard initialization, never a loggable data class.
internal interface AbemaNativeDashSource { val uri: URI; val kids: List<UUID> }
internal class AbemaNewsNativeSource(override val uri: URI, override val kids: List<UUID>) : AbemaNativeDashSource
internal class AbemaChannelNativeSource(val channelId: String, override val uri: URI, override val kids: List<UUID>) : AbemaNativeDashSource
