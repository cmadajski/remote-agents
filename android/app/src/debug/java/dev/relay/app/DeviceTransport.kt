package dev.relay.app

import android.content.Context
import android.net.ConnectivityManager
import android.net.NetworkCapabilities
import java.net.InetAddress
import java.net.Proxy
import javax.net.SocketFactory
import okhttp3.ConnectionSpec

internal fun isTailnetAddress(address: InetAddress): Boolean {
    val bytes = address.address
    return bytes.size == 4 && bytes[0].toInt() == 100 && bytes[1].toInt() in 64..127
}

// A CGNAT address by itself isn't proof of a tunnel. Require an active VPN with a
// tailnet address and route, then bind sockets to that Network, not the system default.
internal fun vpnSockets(context: Context, target: InetAddress): SocketFactory {
    val manager = context.getSystemService(ConnectivityManager::class.java) ?: throw TailnetUnavailable()
    val vpn = manager.activeNetwork ?: throw TailnetUnavailable()
    if (manager.getNetworkCapabilities(vpn)?.hasTransport(NetworkCapabilities.TRANSPORT_VPN) != true) {
        throw TailnetUnavailable()
    }
    val link = manager.getLinkProperties(vpn) ?: throw TailnetUnavailable()
    if (link.linkAddresses.none { isTailnetAddress(it.address) } || link.routes.none { it.matches(target) }) {
        throw TailnetUnavailable()
    }
    return vpn.socketFactory
}

internal fun tailnetTransport(sockets: SocketFactory) = transport.newBuilder()
    .socketFactory(sockets)
    .proxy(Proxy.NO_PROXY)
    .connectionSpecs(listOf(ConnectionSpec.CLEARTEXT))
    .build()

internal fun deviceApi(context: Context, credentials: Credentials): RelayApi {
    if (credentials.origin.isHttps) return RelayApi(credentials, transport)
    require(credentials.origin.toString().removeSuffix("/") == tailnetOrigin)
    val target = InetAddress.getByName(credentials.origin.host) // validated numeric literal
    // Recheck on each request and WebSocket reconnect, including after VPN changes.
    return RelayApi(credentials) { tailnetTransport(vpnSockets(context, target)) }
}
