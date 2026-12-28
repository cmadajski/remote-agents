package dev.relay.app

import java.io.IOException
import java.time.Clock
import java.time.Instant
import java.time.ZoneOffset
import java.util.UUID
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.launch
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.encodeToString
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.jsonObject
import okhttp3.Protocol
import okhttp3.Request
import okhttp3.Response
import okhttp3.ResponseBody.Companion.toResponseBody
import okio.Buffer
import org.junit.Assert.*
import org.junit.Test

class InputSessionTest {
    private val id = UUID.randomUUID().toString()
    private val run = UUID.randomUUID().toString()
    private val requestId = UUID.randomUUID().toString()
    private val time = "2026-12-28T12:00:00.000Z"
    private val deadline = "2026-12-28T12:00:30.000Z"
    private var now = Instant.parse(time)
    private val clock = object : Clock() {
        override fun getZone() = ZoneOffset.UTC
        override fun withZone(zone: java.time.ZoneId) = fixed(now, zone)
        override fun instant() = now
    }
    private val health = Health(1, "mock", listOf("scratch", "replay", "input_fixture"))
    private val agent = Agent(id, INPUT_PROJECT, "mock/fixture", "Test", RunState.running, run, time, time, 5, INPUT_PROFILE)
    private var capabilities = health
    private var snapshot = agent
    private fun event(seq: Long, type: String, json: String) = Event(1, id, run, seq, time, type, Json.parseToJsonElement(json).jsonObject)
    private val tool = event(4, "tool.started", """{"name":"station_preview","toolCallId":"call_t"}""")
    private val request = """{"requestId":"$requestId","action":"preview_station","expiresAt":"$deadline"}"""
    private val question = event(5, "input.requested", request)
    private val resolved = event(6, "input.resolved", """{"requestId":"$requestId","resolution":"deny"}""")
    private val initial = listOf(
        event(1, "state.changed", """{"state":"queued"}"""),
        event(2, "state.changed", """{"state":"starting"}"""),
        event(3, "state.changed", """{"state":"running"}"""), tool, question,
    )
    private val posts = mutableListOf<Request>()
    private var page: (Long) -> EventPage = { EventPage(initial, 5) }
    private var answer: () -> Pair<Int, String> = { 204 to "" }
    private val api = RelayApi(Credentials(parseOrigin("https://relay.example.invalid")!!, "test-only"),
        transport.newBuilder().addInterceptor { chain ->
            val req = chain.request()
            val (status, text) = when (req.url.encodedPath.removePrefix("/api/v1")) {
                "/health" -> 200 to wire.encodeToString(capabilities)
                "/agents/$id" -> 200 to wire.encodeToString(snapshot)
                "/agents/$id/events" -> 200 to wire.encodeToString(page(req.url.queryParameter("after")!!.toLong()))
                "/agents/$id/inputs/$requestId" -> { posts += req; answer() }
                else -> error("Unexpected request")
            }
            Response.Builder().request(req).protocol(Protocol.HTTP_1_1).code(status).message("test")
                .body(text.toResponseBody()).build()
        }.build())
    private fun session() = InputSession(api, id, clock)

    @Test fun onlyPlainMockAndExactAgentScopeEnableTheFixture() = runBlocking {
        for (other in listOf("publication_fixture", "coding_fixture", "review_fixture", "input_fixture")) {
            val mixed = health.copy(capabilities = health.capabilities + other)
            assertFalse(mixed.inputFixture || mixed.reviewFixture || mixed.publicationFixture || mixed.allowsPublication(CODING_PROJECT))
        }
        for (invalid in listOf(health.copy(adapter = "pi"), health.copy(capabilities = listOf("replay")),
            health.copy(capabilities = listOf("input_fixture")), health.copy(capabilities = health.capabilities + "review_fixture"))) {
            capabilities = invalid
            assertTrue(runCatching { session().refresh() }.isFailure)
        }
        capabilities = health
        for (invalid in listOf(agent.copy(projectId = "scratch"), agent.copy(executionProfileId = "scratch"),
            agent.copy(environmentId = "python-double"), agent.copy(modelId = "other"), agent.copy(runId = "x"),
            agent.copy(runId = UUID.randomUUID().toString()), agent.copy(state = RunState.succeeded))) {
            snapshot = invalid
            assertTrue(runCatching { session().refresh() }.isFailure)
        }
        assertThrows(IllegalArgumentException::class.java) { InputSession(api, "../other") }
        assertTrue(posts.isEmpty())
    }

    @Test fun rejectMalformedUnknownOrMisorderedRequestsAndResponses() = runBlocking {
        val bad = listOf(request.replace(requestId, "../other"), request.replace("preview_station", "publish"),
            request.dropLast(1) + ",\"title\":\"allow\"}", request.replace(deadline, time),
            request.replace(deadline, "2026-12-28T12:00:31.000Z"), request.replace(deadline, "invalid"))
        val histories = bad.map { initial.dropLast(1) + event(5, "input.requested", it) } + listOf(
            initial.dropLast(2) + listOf(tool.copy(type = "unknown"), question),
            initial.dropLast(1) + question.copy(runId = UUID.randomUUID().toString()),
            initial.dropLast(1) + question.copy(agentId = UUID.randomUUID().toString()),
            initial + question.copy(seq = 6),
            initial + event(6, "input.resolved", """{"requestId":"$requestId","resolution":"other"}"""),
            initial + event(6, "input.resolved", """{"requestId":"${UUID.randomUUID()}","resolution":"approve"}"""),
        )
        for (events in histories) {
            page = { EventPage(events, events.last().seq) }
            val session = session()
            assertTrue(runCatching { session.refresh() }.isFailure)
            assertNull(session.pending)
        }
        assertTrue(posts.isEmpty())
    }

    @Test fun snapshotCannotEnableAnAlreadyResolvedPageOrHideAGap() = runBlocking {
        val session = session()
        session.refresh()
        val shown = checkNotNull(session.pending)
        snapshot = agent.copy(latestSeq = 6)
        page = { EventPage(listOf(resolved.copy(seq = 7)), 7) }
        assertTrue(runCatching { session.refresh() }.exceptionOrNull() is SequenceGap)
        assertEquals(5L, session.timeline!!.cursor)
        assertNull(session.pending)
        snapshot = agent
        assertTrue(runCatching { session.refresh() }.isFailure) // the higher watermark still applies
        assertTrue(runCatching { session.answer(shown, InputDecision.approve) }.isFailure)
        val another = session()
        page = { after ->
            when (after) {
                0L -> EventPage(initial, 6) // resolution arrived after snapshot
                5L -> EventPage(listOf(question, resolved), 6) // overlapping page
                else -> error("Unexpected cursor")
            }
        }
        another.refresh()
        assertNull(another.pending)
        assertEquals("deny", another.resolution)
        assertEquals(6L, another.timeline!!.cursor)
        assertTrue(posts.isEmpty())
    }

    @Test(timeout = 5000) fun delayedReplayCannotRestoreAQuestionAfterDisconnect() = runBlocking {
        val blocked = CompletableDeferred<Unit>()
        val release = CountDownLatch(1)
        page = {
            blocked.complete(Unit)
            check(release.await(3, TimeUnit.SECONDS))
            EventPage(initial, 5)
        }
        val session = session()
        val read = launch { session.refresh() }
        blocked.await()
        session.disconnect()
        release.countDown()
        read.join()
        assertNull(session.pending)
        session.refresh()
        val question = checkNotNull(session.pending)
        session.disconnect()
        assertTrue(runCatching { session.answer(question, InputDecision.approve) }.isFailure)
        session.refresh()
        assertNotSame(question, session.pending)
        assertTrue(runCatching { session.answer(question, InputDecision.approve) }.isFailure)
        assertTrue(posts.isEmpty())
    }

    @Test fun expiryCheckedAgainAtDecisionAndStopInvalidatesIt() = runBlocking {
        val session = session()
        session.refresh()
        val shown = checkNotNull(session.pending)
        now = Instant.parse(deadline)
        assertNull(session.pending)
        assertTrue(runCatching { session.answer(shown, InputDecision.approve) }.isFailure)
        now = Instant.parse(time)
        snapshot = agent.copy(latestSeq = 6, state = RunState.cancel_requested)
        page = { EventPage(listOf(event(6, "state.changed", """{"state":"cancel_requested"}""")), 6) }
        session.refresh()
        assertNull(session.pending)
        assertTrue(runCatching { session.answer(shown, InputDecision.deny) }.isFailure)
        assertTrue(posts.isEmpty())
    }

    @Test fun ambiguousPostOnlyAllowsAnExplicitMatchingRetryAndNeverRetriesOnRefresh() = runBlocking {
        val session = session()
        session.refresh()
        answer = { throw IOException("Lost") }
        val shown = checkNotNull(session.pending)
        assertTrue(runCatching { session.answer(shown, InputDecision.deny) }.exceptionOrNull() is IOException)
        assertNull(session.pending)
        session.refresh()
        val retry = checkNotNull(session.pending)
        assertTrue(runCatching { session.answer(retry, InputDecision.approve) }.isFailure)
        assertEquals(1, posts.size)
        answer = { 204 to "" }
        session.answer(retry, InputDecision.deny)
        session.refresh() // even a stale read at the old watermark can't reopen an accepted decision
        assertNull(session.pending)
        assertNull(session.resolution)
        assertEquals(2, posts.size)
        for (req in posts) {
            assertEquals("POST", req.method)
            assertEquals("Bearer test-only", req.header("Authorization"))
            assertNull(req.url.query)
            assertTrue(req.body!!.isOneShot())
            assertEquals("""{"runId":"$run","decision":"deny"}""", Buffer().apply { req.body!!.writeTo(this) }.readUtf8())
            val key = UUID.fromString(req.header("Idempotency-Key"))
            assertEquals(posts.first().header("Idempotency-Key"), key.toString())
        }
    }

    @Test fun staleAnswersAndUnexpectedSuccessNeverClaimResolutionOrEchoHostErrors() = runBlocking {
        for (code in listOf(401, 409, 503, 200, 204)) {
            answer = { code to """{"code":"stale_input","message":"not public"}""" }
            val session = session()
            session.refresh()
            val error = runCatching { session.answer(session.pending!!, InputDecision.approve) }.exceptionOrNull()
            if (code >= 400) {
                assertTrue(error is HttpFailure)
                assertEquals(code, (error as HttpFailure).status)
                assertFalse(error.userMessage().contains("not public"))
            } else assertTrue(error is IllegalArgumentException)
            session.refresh() // a rejected or malformed reply never arms the same decision again
            assertNull(session.pending)
            assertNull(session.resolution)
        }
        assertEquals(5, posts.size)
    }
}
