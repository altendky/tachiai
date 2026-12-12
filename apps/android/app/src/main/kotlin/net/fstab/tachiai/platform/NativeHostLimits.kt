package net.fstab.tachiai.platform

import net.fstab.tachiai.core.nativeHostLimits

// The bounds this host keeps on its own mechanisms (threads, queues, sockets,
// timeouts and diagnostic budgets) are the shared core's (#1500).
internal val NATIVE_HOST_LIMITS = nativeHostLimits()
