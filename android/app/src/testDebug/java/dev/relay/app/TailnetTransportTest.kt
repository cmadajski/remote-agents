package dev.relay.app

import java.net.InetAddress
import java.net.Proxy
import javax.net.SocketFactory
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.runBlocking
import okhttp3.Protocol
import okhttp3.Response
import okhttp3.ResponseBody.Companion.toResponseBody
import org.junit.Assert.*
import org.junit.Assume.assumeNotNull
import org.junit.Test

class TailnetTransportTest {
    @Test fun tailnetRoutingPolicy() {
        for (ip in listOf("100.64.0.1", "100.127.255.254")) assertTrue(isTailnetAddress(InetAddress.getByName(ip)))
        for (ip in listOf("100.63.255.255", "100.128.0.0", "10.0.0.1", "::1")) {
            assertFalse(isTailnetAddress(InetAddress.getByName(ip)))
        }
        val sockets = SocketFactory.getDefault()
        val client = tailnetTransport(sockets)
        assertSame(sockets, client.socketFactory)
        assertEquals(Proxy.NO_PROXY, client.proxy)
        assertFalse(client.followRedirects || client.followSslRedirects)
        assertTrue(client.connectionSpecs.none { it.isTls })
    }

    @Test fun httpHealthAndWsRequireTheVpnOnEveryAttempt() = runBlocking {
        assumeNotNull(tailnetOrigin)
        val host = requireNotNull(tailnetOrigin)
        val creds = Credentials(parseOrigin(host)!!, "test-only")
        var checks = 0
        val api = RelayApi(creds) {
            checks++
            if (checks > 1) throw TailnetUnavailable()
            tailnetTransport(SocketFactory.getDefault()).newBuilder().addInterceptor { chain ->
                val req = chain.request()
                assertEquals("$host/api/v1/health", req.url.toString())
                assertEquals("Bearer test-only", req.header("Authorization"))
                Response.Builder().request(req).protocol(Protocol.HTTP_1_1).code(200).message("test")
                    .body("""{"version":1,"adapter":"mock"}""".toResponseBody()).build()
            }.build()
        }
        assertEquals("mock", api.health().adapter)
        val ws = api.streamRequest("a1", 4)
        assertEquals("$host/api/v1/events?agentId=a1&after=4", ws.url.toString())
        assertEquals("Bearer test-only", ws.header("Authorization"))
        assertThrows(TailnetUnavailable::class.java) { runBlocking { api.health() } }
        assertThrows(TailnetUnavailable::class.java) { runBlocking { api.stream("a1", 4).first() } }
        assertEquals(3, checks)
    }
}
