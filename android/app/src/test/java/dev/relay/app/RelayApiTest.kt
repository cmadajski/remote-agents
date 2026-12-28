package dev.relay.app

import java.util.UUID
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.json.Json
import okhttp3.Protocol
import okhttp3.Request
import okhttp3.Response
import okhttp3.ResponseBody.Companion.toResponseBody
import okio.Buffer
import org.junit.Assert.*
import org.junit.Test

class RelayApiTest {
    private val origin = "https://relay.example.invalid:8443"
    private val credentials = Credentials(parseOrigin(origin)!!, "test-only")
    private val requests = mutableListOf<Request>()
    private val agent = """{"id":"a1","projectId":"p","modelId":"m","title":"Test","state":"running","runId":"r","createdAt":"2026-01-02T01:02:03Z","updatedAt":"2026-01-02T01:02:03Z","latestSeq":2}"""

    // Application interceptor: no DNS, listener, trust overrides or credentials on the wire.
    private fun fixture(status: Int = 200, body: (String) -> String) = RelayApi(
        credentials, transport.newBuilder().addInterceptor { chain ->
            val request = chain.request()
            requests += request
            val path = request.url.toString().removePrefix("$origin/api/v1")
            Response.Builder().request(request).protocol(Protocol.HTTP_1_1).code(status).message("fixture")
                .body(body(path).toResponseBody()).build()
        }.build(),
    )

    @Test fun httpsWithOnlyAnExactOptInException() {
        listOf(origin, "https://example.invalid/", "https://[::1]:8080", "https://127.0.0.1").forEach {
            assertNotNull(it, parseOrigin(it))
        }
        listOf("http://host", "wss://host", "https://host/path", "https://host/..", "https://host#",
            "https://host?", "https://host:0", "https://host:70000", "https://host@other", "https://@host",
            "https://host\\other", "https://host%2fevil", "https:///host", "https://host\n").forEach {
            assertNull(it, parseOrigin(it))
        }
        listOf("http://example.invalid:8787", "http://192.168.1.2:8787", "http://127.0.0.1:8787",
            "http://100.63.0.1:8787", "http://100.128.0.1:8787", "http://host.ts.net:8787").forEach {
            assertNull(it, parseOrigin(it))
        }
        val host = tailnetOrigin
        if (host == null) {
            assertNull(parseOrigin("http://100.90.10.2:8787"))
        } else {
            assertEquals(host + "/", parseOrigin(host).toString())
            assertEquals(parseOrigin(host), parseOrigin("$host/"))
            listOf("$host//", "$host/api/v1", "$host/..", "$host?x", "$host#x", "$host@elsewhere",
                host.replace(":8787", ":80"), host.replace("http://", "http://name@"),
                host.replace("http://", "ws://")).forEach { assertNull(it, parseOrigin(it)) }
            for (ip in listOf("100.86.1.2", "100.86.1.3").filterNot { it == BuildConfig.TAILNET_IP }) {
                assertNull(parseOrigin("http://$ip:8787"))
            }
        }
        assertFalse(validToken("test\r\nInjected: true"))
        assertFalse(validToken(""))
        assertFalse(credentials.toString().contains(credentials.token))
        assertFalse(transport.followRedirects)
        assertFalse(transport.followSslRedirects)
        assertTrue(transport.connectionSpecs.all { it.isTls })
    }

    @Test fun authenticatedReadsAndStreamCursor() = runBlocking {
        val api = fixture { path ->
            when (path) {
                "/health" -> """{"version":1,"adapter":"mock"}"""
                "/agents?offset=0&limit=50" -> """{"agents":[$agent]}"""
                "/agents/a1" -> agent
                "/agents/a1/events?after=2" -> """{"events":[],"latestSeq":2}"""
                "/models" -> """{"models":[{"id":"m","name":"Test"}]}"""
                "/projects" -> """{"projects":[{"id":"p","name":"Test","executionProfileIds":["scratch"]},{"id":"q","name":"No","executionProfileIds":["write"]}]}"""
                else -> error("Unexpected route")
            }
        }
        assertEquals("mock", api.health().adapter)
        assertEquals("p", api.projects().single().id)
        assertEquals("m", api.models().single().id)
        assertEquals(api.agent("a1"), api.agents().single())
        assertEquals(2L, api.events("a1", 2).latestSeq)
        val ws = api.streamRequest("a1", 2)
        assertEquals("$origin/api/v1/events?agentId=a1&after=2", ws.url.toString())
        (requests + ws).forEach {
            assertEquals("GET", it.method)
            assertEquals("Bearer test-only", it.header("Authorization"))
            assertFalse(it.url.toString().contains(credentials.token))
        }
    }

    @Test fun exactPostBodiesAndUuidRetries() = runBlocking {
        val api = fixture(201) { agent }
        val launch = Submission(Launch("p", "m", "test"))
        val follow = Submission(FollowUp("again"))
        api.launch(launch)
        api.launch(launch.forRequest(launch.body.copy()))
        api.followUp("a1", follow)
        api.followUp("a1", follow.forRequest(FollowUp("again")))
        val confirmedRun = UUID.randomUUID().toString()
        api.cancel("a1", confirmedRun)
        assertNotEquals(launch.key, launch.forRequest(launch.body.copy(modelId = "other")).key)
        assertNotEquals(follow.key, follow.forRequest(FollowUp("different")).key)
        val ids = listOf(launch.key, launch.key, follow.key, follow.key, null)
        requests.forEachIndexed { index, request ->
            val key = request.header("Idempotency-Key")?.let(UUID::fromString)
            assertEquals(ids[index], key)
            assertEquals(if (index == 4) confirmedRun else null, request.header("X-Relay-Run-Id"))
            assertEquals("POST", request.method)
            assertEquals("Bearer test-only", request.header("Authorization"))
            val payload = Buffer().apply { request.body!!.writeTo(this) }.readUtf8()
            when (request.url.encodedPath) {
                "/api/v1/agents" -> assertEquals(Json.parseToJsonElement(
                    """{"projectId":"p","modelId":"m","prompt":"test","executionProfileId":"scratch"}"""), Json.parseToJsonElement(payload))
                "/api/v1/agents/a1/messages" -> assertEquals("""{"prompt":"again"}""", payload)
                "/api/v1/agents/a1/cancel" -> assertEquals("", payload)
                else -> fail("Unexpected route")
            }
        }
    }

    @Test fun rejectUnsafeIdsAndInvalidPromptsBeforeDispatch() {
        val api = fixture { agent }
        listOf("../x", "..", ".", "a?b", "a/b", "").forEach {
            assertThrows(IllegalArgumentException::class.java) { runBlocking { api.agent(it) } }
        }
        listOf("", " \n\t", "a".repeat(8001)).forEach {
            assertThrows(IllegalArgumentException::class.java) { runBlocking { api.launch(Submission(Launch("p", "m", it))) } }
            assertThrows(IllegalArgumentException::class.java) { runBlocking { api.followUp("a1", Submission(FollowUp(it))) } }
        }
        assertTrue(requests.isEmpty())
        assertTrue("a".repeat(8000).validPrompt())
    }

    @Test fun demoCatalogAndLaunchRequireKnownBindings() = runBlocking {
        val launched = agent.replace("\"p\"", "\"review-demo\"")
            .replace("\"modelId\"", "\"environmentId\":\"python-demo\",\"executionProfileId\":\"demo-write\",\"modelId\"")
        val api = fixture { path ->
            when (path) {
                "/health" -> """{"version":1,"adapter":"mock","capabilities":["review_fixture"]}"""
                "/projects" -> """{"projects":[{"id":"review-demo","name":"Synthetic",
                    "executionProfileIds":["demo-write","shell"],"environments":[
                    {"id":"python-demo","name":"Example"},{"id":"other","name":"Other"}]}]}"""
                "/agents" -> launched
                else -> error("Unexpected route")
            }
        }
        assertTrue(api.health().reviewFixture)
        assertFalse(api.health().copy(adapter = "pi").reviewFixture)
        val project = api.projects().single()
        assertEquals(listOf("demo-write"), project.executionProfileIds)
        assertEquals(listOf("python-demo"), project.environments.map { it.id })
        val launch = Launch("review-demo", "m", "Review", "demo-write", "python-demo")
        assertTrue(project.accepts(launch))
        assertFalse(project.accepts(launch.copy(environmentId = "assets-demo")))
        assertFalse(project.accepts(launch.copy(executionProfileId = "demo-read")))
        assertEquals("python-demo", api.launch(Submission(launch)).environmentId)
        val payload = Buffer().apply { requests.last().body!!.writeTo(this) }.readUtf8()
        assertEquals(Json.parseToJsonElement("""{"projectId":"review-demo","modelId":"m","prompt":"Review",
            "executionProfileId":"demo-write","environmentId":"python-demo"}"""), Json.parseToJsonElement(payload))
        for (bad in listOf(launch.copy(environmentId = null), launch.copy(executionProfileId = "shell"),
            launch.copy(projectId = "scratch"), launch.copy(environmentId = "other"))) {
            assertThrows(IllegalArgumentException::class.java) { runBlocking { api.launch(Submission(bad)) } }
        }
        assertEquals(4, requests.size)
    }

    private val revision = "a".repeat(64)
    private val reviewPage = """{
        "agentId":"a1","runId":"r","revision":"$revision","projectId":"review-demo",
        "executionProfileId":"demo-write","environmentId":"python-demo","synthetic":true,
        "base":"simulated:${"b".repeat(40)}","tip":"simulated:${"c".repeat(64)}","branch":"relay/a1","destination":null,
        "checkpoint":{"status":"verified","id":"demo","timestamp":"2026-01-02T01:02:03Z"},"tests":"passed",
        "excluded":[],"suggestedMessage":"Fix","totalFiles":4,"additions":4,"deletions":0,"blockers":[],
        "canApprove":true,"files":[{"path":"a.txt","kind":"added","oldMode":null,"newMode":"100644",
        "additions":1,"deletions":0,"binary":false,"truncated":false,"diff":"+Example\n"}],
        "offset":3,"nextOffset":null,"review":null}
    """.trimIndent()

    @Test fun paginatedDiffAndExactDecisionRetryAreAuthenticated() = runBlocking {
        val api = fixture { path ->
            when (path) {
                "/agents/a1/changes?offset=3&revision=$revision" -> reviewPage
                "/agents/a1/review" -> """{"agentId":"a1","runId":"r","revision":"$revision","decision":"approve",
                    "commitMessage":"New\n🌊","recordedAt":"2026-01-02T01:02:03Z"}"""
                else -> error("Unexpected route")
            }
        }
        val page = api.changes("a1", 3, revision)
        assertEquals("+Example\n", page.files.single().diff)
        assertNull(page.nextOffset)
        val submission = Submission(ReviewRequest(page.runId, revision, "approve", "New\n🌊"))
        val result = api.review("a1", submission)
        assertEquals(result, api.review("a1", submission.forRequest(submission.body.copy())))
        assertNotEquals(submission.key, submission.forRequest(submission.body.copy(decision = "reject")).key)
        assertTrue(requests.all { it.header("Authorization") == "Bearer test-only" })
        requests.drop(1).forEach { request ->
            assertEquals("POST", request.method)
            assertEquals(submission.key.toString(), request.header("Idempotency-Key"))
            val actual = Buffer().apply { request.body!!.writeTo(this) }.readUtf8()
            assertEquals(Json.parseToJsonElement("""{"runId":"r","revision":"$revision","decision":"approve",
                "commitMessage":"New\n🌊"}"""), Json.parseToJsonElement(actual))
        }
    }

    @Test fun failClosedOnStaleOrMismatchedReviewResponses() {
        val conflict = fixture(409) { """{"code":"stale_review","message":"Refresh"}""" }
        val failure = assertThrows(HttpFailure::class.java) { runBlocking { conflict.changes("a1") } }
        assertEquals("stale_review", failure.code)
        for ((from, to) in listOf("\"a1\"" to "\"a2\"", revision to "f".repeat(64), "relay/a1" to "main",
            "\"destination\":null" to "\"destination\":\"external\"", "\"synthetic\":true" to "\"synthetic\":false",
            "\"truncated\":false" to "\"truncated\":true", "passed" to "failed", "verified" to "missing",
            "\"offset\":3" to "\"offset\":0", "\"totalFiles\":4" to "\"totalFiles\":99")) {
            val api = fixture { reviewPage.replace(from, to) }
            assertThrows(IllegalArgumentException::class.java) { runBlocking { api.changes("a1", 3, revision) } }
        }
        val badReceipt = fixture { """{"agentId":"a1","runId":"r","revision":"$revision","decision":"approve",
            "commitMessage":"Different","recordedAt":"2026-01-02T01:02:03Z"}""" }
        val body = ReviewRequest("r", revision, "approve", "Fix")
        assertThrows(IllegalArgumentException::class.java) { runBlocking { badReceipt.review("a1", Submission(body)) } }
        requests.clear()
        assertThrows(IllegalArgumentException::class.java) { runBlocking { badReceipt.changes("a1", 3) } }
        for (invalid in listOf(body.copy(decision = "push"), body.copy(commitMessage = "a\u202eb"),
            body.copy(commitMessage = " "), body.copy(commitMessage = "a".repeat(1025)), body.copy(revision = "../"))) {
            assertThrows(IllegalArgumentException::class.java) { runBlocking { badReceipt.review("a1", Submission(invalid)) } }
        }
        assertTrue(requests.isEmpty())
    }

    @Test fun safeErrorMessages() {
        val api = fixture(401) { """{"code":"unauthorized","message":"Bearer test-only"}""" }
        val failure = assertThrows(HttpFailure::class.java) { runBlocking { api.health() } }
        assertTrue(failure.authentication)
        assertFalse(failure.description.contains(credentials.token))
        assertFalse(failure.userMessage().contains(credentials.token))
        assertFalse(IllegalArgumentException(credentials.token).userMessage().contains(credentials.token))
    }
}
