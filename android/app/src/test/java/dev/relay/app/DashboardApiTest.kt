package dev.relay.app

import kotlinx.coroutines.runBlocking
import okhttp3.Protocol
import okhttp3.Request
import okhttp3.Response
import okhttp3.ResponseBody.Companion.toResponseBody
import org.junit.Assert.*
import org.junit.Test

class DashboardApiTest {
    private val health = Health(1, "pi", listOf("history", "host_metrics"))
    private val requests = mutableListOf<Request>()
    private val time = "2026-01-02T01:02:03Z"
    private val id = "85db7a6f-c53e-4417-9267-c939a2bd4720"
    private val run = """{"id":"$id","agentId":"a1","projectId":"scratch","modelId":"m",
        "title":"First task","state":"cancelled","createdAt":"$time","startedAt":null,"endedAt":"$time"}"""
    private val page = """{"runs":[$run],"nextBefore":"9007199254740993"}"""
    private val host = """{"sampledAt":"$time","adapter":"pi","piVersion":"1.9.0",
        "active":1,"queued":2,"capacity":3,"cpuPercent":21.5,
        "memory":{"totalBytes":17179869184,"availableBytes":4294967296},"disk":null}"""

    // The interceptor always supplies the response; no listener, DNS or provider involved.
    private fun fixture(body: String, code: Int = 200): RelayApi {
        val client = transport.newBuilder().addInterceptor { chain ->
            val request = chain.request()
            requests += request
            Response.Builder().request(request).protocol(Protocol.HTTP_1_1).code(code).message("fixture")
                .body(body.toResponseBody()).build()
        }.build()
        return RelayApi(Credentials(parseOrigin("https://dashboard.invalid")!!, "test-only"), client)
    }

    @Test fun historyUsesOnlyAuthenticatedGetAndExactKeysetFilters() = runBlocking {
        val first = fixture(page).history(health, HistoryFilter(), null)!!
        assertEquals(HistoryRun(id, "a1", "scratch", "m", "First task", RunState.cancelled, time, null, time), first.runs.single())
        assertEquals("limit=25", requests.single().url.encodedQuery)
        val project = "a + &state=other"
        val last = fixture("""{"runs":[],"nextBefore":null}""").history(health,
            HistoryFilter(RunState.interrupted, project), first.nextBefore)!!
        assertNull(last.nextBefore)
        val url = requests.last().url
        assertEquals(setOf("limit", "state", "projectId", "before"), url.queryParameterNames)
        assertEquals("25", url.queryParameter("limit"))
        assertEquals("9007199254740993", url.queryParameter("before"))
        assertEquals(listOf("interrupted"), url.queryParameterValues("state"))
        assertEquals(project, url.queryParameter("projectId"))
        requests.forEach {
            assertEquals("GET", it.method)
            assertEquals("/api/v1/history", it.url.encodedPath)
            assertEquals("Bearer test-only", it.header("Authorization"))
            assertNull(it.header("Idempotency-Key"))
            assertFalse(it.url.toString().contains("test-only"))
        }
    }

    @Test fun noNewRoutesOnLegacyHostOrWithInvalidQueries() {
        val api = fixture(page)
        val old = Health(1, "mock")
        runBlocking {
            assertNull(api.history(old, HistoryFilter(), null))
            assertNull(api.host(old))
        }
        for (bad in listOf("", "0", "-1", "1.0", "1&limit=2", " 2")) {
            assertThrows(IllegalArgumentException::class.java) { runBlocking { api.history(health, HistoryFilter(), bad) } }
        }
        for (bad in RunState.entries.filter { it.active }) {
            assertThrows(IllegalArgumentException::class.java) { HistoryFilter(bad) }
        }
        assertThrows(IllegalArgumentException::class.java) { runBlocking { api.dashboardGet<HistoryPage>("agents") } }
        assertThrows(IllegalArgumentException::class.java) {
            runBlocking { api.dashboardGet<HistoryPage>("history", mapOf("search" to "local")) }
        }
        assertTrue(requests.isEmpty())
    }

    @Test fun rejectMismatchedOrUnusableHistoryPages() {
        fun reject(body: String, filter: HistoryFilter = HistoryFilter(), before: String? = null) {
            assertThrows(IllegalArgumentException::class.java) { runBlocking { fixture(body).history(health, filter, before) } }
        }
        reject(page.replace("cancelled", "running"))
        reject(page.replace(id, "not-a-uuid"))
        reject(page.replace(run, "$run,$run"))
        reject(page.replace("9007199254740993", "0"))
        reject(page, before = "9007199254740993")
        reject(page, HistoryFilter(RunState.succeeded))
        reject(page, HistoryFilter(projectId = "elsewhere"))
    }

    @Test fun aggregateHostNumbersAreNotNarrowedOrFilledIn() = runBlocking {
        val metrics = fixture(host).host(health)!!
        assertEquals(HostMetrics(time, "pi", "1.9.0", 1, 2, 3, 21.5, ByteUsage(17179869184L, 4294967296L), null), metrics)
        val memory = metrics.memory!!
        assertEquals(12884901888L, memory.usedBytes)
        assertEquals(0.75, memory.usedFraction, 0.0)
        assertEquals("12 / 16 GiB", memory.display())
        val request = requests.single()
        assertEquals("GET", request.method)
        assertEquals("/api/v1/host", request.url.encodedPath)
        assertNull(request.url.query)
        assertEquals("Bearer test-only", request.header("Authorization"))
        val partial = fixture(host.replace("21.5", "null").replace("\"1.9.0\"", "null")).host(health)!!
        assertNull(partial.cpuPercent)
        assertNull(partial.piVersion)
        assertNull(partial.disk)
    }

    @Test fun rejectOutOfRangeAndMismatchedHostReadings() {
        for ((from, to) in listOf("21.5" to "100.01", "21.5" to "-1", "17179869184" to "0",
            "4294967296" to "-1", "4294967296" to "17179869185", "\"pi\"" to "\"mock\"", "queued\":2" to "queued\":-1")) {
            assertThrows(IllegalArgumentException::class.java) { runBlocking { fixture(host.replace(from, to)).host(health) } }
        }
    }

    @Test fun dashboardAuthFailuresUseExistingSafeMessages() {
        val api = fixture("""{"code":"unauthorized","message":"test-only"}""", 403)
        val error = assertThrows(HttpFailure::class.java) { runBlocking { api.history(health, HistoryFilter(), null) } }
        assertTrue(error.authentication)
        assertFalse(error.userMessage().contains("test-only"))
        assertEquals(1, requests.size)
    }
}
