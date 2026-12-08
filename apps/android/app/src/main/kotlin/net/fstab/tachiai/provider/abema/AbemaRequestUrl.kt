package net.fstab.tachiai.provider.abema

import net.fstab.tachiai.core.AbemaRequest
import net.fstab.tachiai.core.abemaRequestUrl

// The shared core's ABEMA request grammar (#1300): the one URL of each
// metadata or live setup request, which the web builds and desktop's CORS
// rules admit too. Callers pass IDs they have already checked, so a refusal
// is a programming error. Admission compares against abemaRequestUrl itself,
// where a refused request matches nothing.
internal fun abemaUrl(request: AbemaRequest): String = requireNotNull(abemaRequestUrl(request))
