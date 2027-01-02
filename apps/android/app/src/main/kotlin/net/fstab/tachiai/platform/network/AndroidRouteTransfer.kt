package net.fstab.tachiai.platform.network

import android.content.Context
import android.content.pm.PackageManager
import android.net.ConnectivityManager
import android.net.NetworkCapabilities
import android.net.nsd.NsdManager
import android.net.nsd.NsdServiceInfo
import android.net.wifi.WifiManager
import android.os.Build
import android.os.ext.SdkExtensions
import java.io.Closeable
import java.net.Inet4Address
import java.net.InetAddress
import java.net.InetSocketAddress
import java.security.SecureRandom
import java.util.concurrent.CountDownLatch
import java.util.concurrent.Executor
import java.util.concurrent.LinkedBlockingQueue
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicReference
import net.fstab.tachiai.core.routeTransferDiscovery

// Android's side of route transfer (#2041): network service discovery, the
// local network permission, the multicast lock and the device's address for
// the QR code. Nothing here logs a code, an address with a code or any bytes.

// Android 17's local network permission (API 37, NEARBY_DEVICES group):
// advertising, discovery, accepting and connecting on the local network all
// need it for an app targeting 37. Earlier releases have no such permission.
internal const val LOCAL_NETWORK_PERMISSION = "android.permission.ACCESS_LOCAL_NETWORK"
private const val LOCAL_NETWORK_PERMISSION_SDK = 37
// NsdManager.FAILURE_PERMISSION_DENIED (API 37).
private const val NSD_FAILURE_PERMISSION_DENIED = 7

internal fun localNetworkPermissionNeeded(context: Context): Boolean =
    Build.VERSION.SDK_INT >= LOCAL_NETWORK_PERMISSION_SDK &&
        context.checkSelfPermission(LOCAL_NETWORK_PERMISSION) != PackageManager.PERMISSION_GRANTED

// The device's IPv4 address on a Wi-Fi or Ethernet network, for the QR code;
// null where it has none (a VPN's or a mobile network's address would not
// reach the other device).
@Suppress("DEPRECATION") // allNetworks: the one way to see networks other than the default.
internal fun routeTransferLanAddress(context: Context): String? {
    val connectivity = context.getSystemService(ConnectivityManager::class.java) ?: return null
    val networks = (listOfNotNull(connectivity.activeNetwork) + connectivity.allNetworks).distinct()
    for (network in networks) {
        val capabilities = connectivity.getNetworkCapabilities(network) ?: continue
        if (capabilities.hasTransport(NetworkCapabilities.TRANSPORT_VPN)) continue
        if (!capabilities.hasTransport(NetworkCapabilities.TRANSPORT_WIFI) &&
            !capabilities.hasTransport(NetworkCapabilities.TRANSPORT_ETHERNET)) continue
        val address = connectivity.getLinkProperties(network)?.linkAddresses?.map { it.address }
            ?.firstOrNull { it is Inet4Address && !it.isLoopbackAddress && !it.isLinkLocalAddress && !it.isAnyLocalAddress }
        if (address != null) return address.hostAddress
    }
    return null
}

// Before T extensions 7 an app receives multicast (mDNS replies) only while
// it holds a multicast lock; later the system manages it for a foreground
// app (NsdManager reference, "Wi-Fi Multicast Lock").
internal fun routeTransferMulticastLock(context: Context): WifiManager.MulticastLock? {
    val needed = Build.VERSION.SDK_INT < Build.VERSION_CODES.R ||
        runCatching { SdkExtensions.getExtensionVersion(Build.VERSION_CODES.TIRAMISU) < 7 }.getOrDefault(true)
    if (!needed) return null
    val wifi = context.applicationContext.getSystemService(WifiManager::class.java) ?: return null
    return runCatching {
        wifi.createMulticastLock("tachiai-route-transfer").apply { setReferenceCounted(false); acquire() }
    }.getOrNull()
}

internal fun WifiManager.MulticastLock.releaseQuietly() { runCatching { if (isHeld) release() } }

// A Receive's advertisement: the core's service type, a random instance name
// and no TXT data. onFailed is called once if Android refuses it, with
// whether the local network permission was the reason.
internal class RouteTransferAdvertisement(context: Context, port: Int, random: SecureRandom,
    private val onFailed: (permissionDenied: Boolean) -> Unit) : Closeable {
    private val nsd = context.getSystemService(NsdManager::class.java)
    private var registered = false
    private var closed = false
    private val listener = object : NsdManager.RegistrationListener {
        override fun onServiceRegistered(info: NsdServiceInfo) {
            val close = synchronized(this@RouteTransferAdvertisement) { registered = true; closed }
            if (close) unregister()
        }
        override fun onRegistrationFailed(info: NsdServiceInfo, errorCode: Int) {
            if (!synchronized(this@RouteTransferAdvertisement) { closed }) onFailed(errorCode == NSD_FAILURE_PERMISSION_DENIED)
        }
        override fun onServiceUnregistered(info: NsdServiceInfo) {}
        override fun onUnregistrationFailed(info: NsdServiceInfo, errorCode: Int) {}
    }

    init {
        val name = ByteArray(6).also(random::nextBytes).joinToString("", "Tachiai ") { "%02x".format(it) }
        val info = NsdServiceInfo().apply {
            serviceName = name
            serviceType = routeTransferDiscovery().serviceType
            this.port = port
        }
        try { nsd.registerService(info, NsdManager.PROTOCOL_DNS_SD, listener) }
        catch (_: RuntimeException) { onFailed(false) }
    }

    private fun unregister() { runCatching { nsd.unregisterService(listener) } }

    override fun close() {
        val unregister = synchronized(this) { if (closed) return; closed = true; registered }
        if (unregister) unregister()
    }
}

// The receivers network service discovery finds, resolved one at a time as
// the sender asks for them.
internal class NsdRouteTransferCandidates(context: Context, private val executor: Executor) : RouteTransferCandidates, Closeable {
    private val nsd = context.getSystemService(NsdManager::class.java)
    private val found = LinkedBlockingQueue<NsdServiceInfo>()
    @Volatile private var closed = false
    @Volatile var permissionDenied = false
        private set
    private var discovering = false
    private val listener = object : NsdManager.DiscoveryListener {
        override fun onDiscoveryStarted(serviceType: String) {
            val stop = synchronized(this@NsdRouteTransferCandidates) { discovering = true; closed }
            if (stop) stopDiscovery()
        }
        override fun onServiceFound(info: NsdServiceInfo) { if (!closed) found.offer(info) }
        override fun onServiceLost(info: NsdServiceInfo) {}
        override fun onDiscoveryStopped(serviceType: String) {}
        override fun onStartDiscoveryFailed(serviceType: String, errorCode: Int) {
            if (errorCode == NSD_FAILURE_PERMISSION_DENIED) permissionDenied = true
            found.offer(END)
        }
        override fun onStopDiscoveryFailed(serviceType: String, errorCode: Int) {}
    }

    init {
        try { nsd.discoverServices(routeTransferDiscovery().serviceType, NsdManager.PROTOCOL_DNS_SD, listener) }
        catch (_: RuntimeException) { found.offer(END) }
    }

    override fun next(deadlineNanos: Long): InetSocketAddress? {
        while (!closed) {
            val remaining = deadlineNanos - System.nanoTime()
            if (remaining <= 0) return null
            val info = found.poll(remaining, TimeUnit.NANOSECONDS) ?: return null
            if (info === END) { found.offer(END); return null }
            resolve(info, deadlineNanos)?.let { return it }
        }
        return null
    }

    private fun resolve(info: NsdServiceInfo, deadlineNanos: Long): InetSocketAddress? {
        val done = CountDownLatch(1)
        val result = AtomicReference<InetSocketAddress?>()
        fun take(resolved: NsdServiceInfo) {
            address(resolved)?.let { result.compareAndSet(null, it) }
            done.countDown()
        }
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE) {
            val callback = object : NsdManager.ServiceInfoCallback {
                override fun onServiceInfoCallbackRegistrationFailed(errorCode: Int) {
                    if (errorCode == NSD_FAILURE_PERMISSION_DENIED) permissionDenied = true
                    done.countDown()
                }
                override fun onServiceUpdated(serviceInfo: NsdServiceInfo) {
                    if (serviceInfo.hostAddresses.isNotEmpty() && serviceInfo.port > 0) take(serviceInfo)
                }
                override fun onServiceLost() { done.countDown() }
                override fun onServiceInfoCallbackUnregistered() {}
            }
            try {
                nsd.registerServiceInfoCallback(info, executor, callback)
            } catch (_: RuntimeException) { return null }
            try { await(done, deadlineNanos) } finally { runCatching { nsd.unregisterServiceInfoCallback(callback) } }
        } else {
            @Suppress("DEPRECATION")
            val listener = object : NsdManager.ResolveListener {
                override fun onResolveFailed(serviceInfo: NsdServiceInfo, errorCode: Int) { done.countDown() }
                override fun onServiceResolved(serviceInfo: NsdServiceInfo) { take(serviceInfo) }
            }
            try {
                @Suppress("DEPRECATION") nsd.resolveService(info, listener)
            } catch (_: RuntimeException) { return null }
            await(done, deadlineNanos)
        }
        return result.get()
    }

    private fun await(done: CountDownLatch, deadlineNanos: Long) {
        done.await((deadlineNanos - System.nanoTime()).coerceAtLeast(0), TimeUnit.NANOSECONDS)
    }

    private fun address(info: NsdServiceInfo): InetSocketAddress? {
        val addresses: List<InetAddress> = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE) info.hostAddresses
            else @Suppress("DEPRECATION") listOfNotNull(info.host)
        val host = addresses.firstOrNull { it is Inet4Address } ?: addresses.firstOrNull() ?: return null
        return if (info.port in 1..65535) InetSocketAddress(host, info.port) else null
    }

    private fun stopDiscovery() { runCatching { nsd.stopServiceDiscovery(listener) } }

    override fun close() {
        val stop = synchronized(this) { if (closed) return; closed = true; discovering }
        found.offer(END)
        if (stop) stopDiscovery()
    }

    private companion object { val END = NsdServiceInfo() }
}
