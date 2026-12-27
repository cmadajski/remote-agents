package dev.relay.app

import android.security.NetworkSecurityPolicy
import androidx.test.platform.app.InstrumentationRegistry
import java.net.InetAddress
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Assume.assumeTrue
import org.junit.Test

class TailnetTest {
    @Test fun androidCleartextPolicyMatchesTheBuild() {
        val policy = NetworkSecurityPolicy.getInstance()
        for (host in listOf("example.invalid", "192.168.1.1", "100.100.100.100")) {
            assertFalse(policy.isCleartextTrafficPermitted(host))
        }
        if (BuildConfig.TAILNET_IP.isNotEmpty()) {
            assertTrue(policy.isCleartextTrafficPermitted(BuildConfig.TAILNET_IP))
            assertFalse(policy.isCleartextTrafficPermitted("other." + BuildConfig.TAILNET_IP))
        } else {
            assertFalse(policy.isCleartextTrafficPermitted("100.64.0.1"))
        }
    }

    // Opt-in: validates the actual phone VPN and socket binding without contacting any host.
    @Test fun bindSocketToActiveTailnet() {
        assumeTrue(InstrumentationRegistry.getArguments().getString("relayCheckVpn") == "true")
        val target = InetAddress.getByName(requireNotNull(parseOrigin(requireNotNull(tailnetOrigin))).host)
        val context = InstrumentationRegistry.getInstrumentation().targetContext
        vpnSockets(context, target).createSocket().use { assertFalse(it.isConnected) }
    }
}
