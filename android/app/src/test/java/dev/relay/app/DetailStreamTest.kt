package dev.relay.app

import java.io.IOException
import java.time.Instant
import java.util.UUID
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.delay
import kotlinx.coroutines.job
import kotlinx.coroutines.joinAll
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeout
import kotlinx.serialization.encodeToString
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.jsonObject
import okhttp3.Protocol
import okhttp3.Request
import okhttp3.Response
import okhttp3.ResponseBody.Companion.toResponseBody
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import okio.Buffer
import okio.ByteString
import org.junit.Assert.*
import org.junit.Test

/** Drive the production foreground monitor and OkHttp listener, not a second replay loop. */
class DetailStreamTest {
    private val credentials = Credentials(parseOrigin("https://stream.example.invalid")!!, "test-only")
    private val id = UUID.randomUUID().toString()
    private val run = UUID.randomUUID().toString()
    private val requestId = UUID.randomUUID().toString()
    private val time = Instant.now()
    private val health = Health(1, "mock", listOf("input_fixture", "replay"))
    private fun event(seq: Long, type: String, json: String) = Event(1, id, run, seq, time.toString(), type,
        Json.parseToJsonElement(json).jsonObject)
    private val journal = listOf(
        event(1, "state.changed", """{"state":"queued"}"""),
        event(2, "state.changed", """{"state":"starting"}"""),
        event(3, "state.changed", """{"state":"running"}"""),
        event(4, "tool.started", """{"name":"station_preview","toolCallId":"t"}"""),
        event(5, "input.requested", """{"requestId":"$requestId","action":"preview_station","expiresAt":"${time.plusSeconds(30)}"}"""),
        event(6, "input.resolved", """{"requestId":"$requestId","resolution":"deny"}"""),
        event(7, "run.settled", """{"state":"succeeded"}"""),
    )
    @Volatile private var snapshot = Agent(id, INPUT_PROJECT, "mock/fixture", "Test", RunState.running, run,
        time.toString(), time.toString(), 5, INPUT_PROFILE)
    @Volatile private var events = journal.take(5)
    @Volatile private var beforePage: () -> Unit = {}
    @Volatile private var onPost: () -> Unit = {}
    private val cursors = CopyOnWriteArrayList<Long>()
    private val posts = CopyOnWriteArrayList<Request>()
    private val upgrades = Channel<Socket>(Channel.UNLIMITED)

    private fun response(request: Request, code: Int, body: String = "") = Response.Builder().request(request)
        .protocol(Protocol.HTTP_1_1).code(code).message("test").body(body.toResponseBody()).build()

    private val http = transport.newBuilder().addInterceptor { chain ->
        val request = chain.request()
        assertEquals("Bearer test-only", request.header("Authorization"))
        val path = request.url.encodedPath.removePrefix("/api/v1")
        if (request.method == "POST") {
            posts += request
            assertEquals("/agents/$id/inputs/$requestId", path)
            assertTrue(request.body!!.isOneShot())
            assertEquals("""{"runId":"$run","decision":"deny"}""", Buffer().apply { request.body!!.writeTo(this) }.readUtf8())
            onPost()
            response(request, 204)
        } else {
            assertEquals("GET", request.method)
            val result = when (path) {
                "/health" -> wire.encodeToString(health)
                "/agents/$id" -> wire.encodeToString(snapshot)
                "/agents/$id/events" -> {
                    val after = request.url.queryParameter("after")!!.toLong()
                    cursors += after
                    val rows = events
                    beforePage()
                    wire.encodeToString(EventPage(rows.filter { it.seq > after }.take(2), rows.last().seq))
                }
                else -> error("Unexpected route: $path")
            }
            response(request, 200, result)
        }
    }.build()

    private inner class Socket(private val upgrade: Request, val listener: WebSocketListener) : WebSocket {
        val cancelled = CompletableDeferred<Unit>()
        fun accept() = listener.onOpen(this, response(upgrade, 101))
        fun frame(seq: Int) = listener.onMessage(this, wire.encodeToString(journal[seq - 1]))
        override fun request() = upgrade
        override fun cancel() { cancelled.complete(Unit) }
        override fun queueSize() = 0L
        override fun close(code: Int, reason: String?) = true
        override fun send(text: String): Boolean = error("Read-only socket")
        override fun send(bytes: ByteString): Boolean = error("Read-only socket")
    }

    private val sockets = WebSocket.Factory { request, listener ->
        Socket(request, listener).also { upgrades.trySend(it).getOrThrow() }
    }

    private suspend fun upgrade(after: Int = 5) = upgrades.receive().also { socket ->
        val request = socket.request()
        assertEquals("GET", request.method)
        assertEquals("Bearer test-only", request.header("Authorization"))
        assertEquals("${credentials.origin}api/v1/events?agentId=$id&after=$after", request.url.toString())
    }

    // The interceptor runs on real Dispatchers.IO. Hold just the chosen reply,
    // never the main-thread monitor, and order the test by observed transitions.
    private class Gate {
        val entered = CompletableDeferred<Unit>()
        val release = CountDownLatch(1)
        fun hold() {
            entered.complete(Unit)
            check(release.await(5, TimeUnit.SECONDS))
        }
    }

    private suspend fun until(done: () -> Boolean) { while (!done()) delay(1) }
    private suspend fun RelayState.offer(): StationOffer {
        until { station?.ui is StationOffer }
        return station!!.ui as StationOffer
    }

    private fun detail(test: suspend RelayState.() -> Unit) = runBlocking {
        withTimeout(8_000) {
            val state = RelayState(this, object : SavedConnection {
                override fun load() = credentials
                override fun save(credentials: Credentials) = error("No credential writes")
                override fun clear() = error("No credential writes")
            }) { RelayApi(it, http, sockets) }
            try {
                until { state.screen == Screen.Agents }
                state.open(snapshot)
                state.setForeground(true)
                state.test()
            } finally {
                state.setForeground(false)
            }
        }
    }

    @Test fun backfillThroughPageWatermarkThenHandshakeLiveQuestionAndSettlement() {
        snapshot = snapshot.copy(latestSeq = 2, state = RunState.starting)
        events = journal.take(4) // The run advanced between snapshot and first page.
        detail {
            val socket = upgrade(4)
            assertEquals(listOf(0L, 2L), cursors)
            assertFalse(online)
            assertNull(station)
            snapshot = snapshot.copy(latestSeq = 4, state = RunState.running)
            socket.accept()
            until { online && cursors.size == 4 && station?.ui == null }
            events = journal.take(5)
            snapshot = snapshot.copy(latestSeq = 5)
            socket.frame(4) // overlapping delivery
            socket.frame(5)
            socket.frame(5)
            val shown = offer()
            assertEquals(5L, shown.cursor)
            assertEquals(listOf(0L, 2L, 0L, 2L, 4L), cursors)
            assertEquals(1, timeline!!.entries.count { it.tool })
            events = journal.take(6)
            snapshot = snapshot.copy(latestSeq = 6)
            socket.frame(6)
            until { station?.ui == StationNotice.Denied }
            assertFalse(timeline!!.canFollowUp)
            events = journal
            snapshot = snapshot.copy(latestSeq = 7, state = RunState.succeeded)
            socket.frame(7)
            until { timeline!!.cursor == 7L && station?.ui == StationNotice.Denied }
            assertTrue(timeline!!.canFollowUp)
            answerStation(shown, InputDecision.approve)
            until { !busy }
            assertTrue(posts.isEmpty())
        }
    }

    @Test fun gapRevokesOfferAndAutomaticReconnectMustCoverTheObservedSequence() = detail {
        val socket = upgrade()
        socket.accept()
        val stale = offer()
        socket.frame(7) // Snapshot still says 5. The stream skips the resolution at 6.
        socket.cancelled.await()
        until { !online && station?.ui == null }
        assertEquals(5L, timeline!!.cursor)
        assertFalse(timeline!!.caughtUp)
        // An equally stale page on the automatic retry must not clear the gap.
        until { cursors.last() == 5L && connection.startsWith("Missing events.") }
        assertFalse(timeline!!.caughtUp)
        assertTrue(upgrades.tryReceive().isFailure)
        events = journal
        refresh()
        val resumed = upgrade(7)
        assertEquals(listOf(5L, 5L), cursors.takeLast(2))
        snapshot = snapshot.copy(latestSeq = 7, state = RunState.succeeded)
        resumed.accept()
        until { online && station?.ui == StationNotice.Denied }
        answerStation(stale, InputDecision.approve)
        until { !busy }
        assertTrue(posts.isEmpty())
    }

    @Test fun backgroundDuringVerificationCancelsSocketAndIgnoresLateReadAndFrames() = detail {
        val socket = upgrade()
        val gate = Gate()
        beforePage = { gate.hold(); throw IOException("late failure") }
        try {
            socket.accept()
            gate.entered.await()
            assertEquals(StationNotice.Checking, station?.ui)
            val oldReads = currentCoroutineContext().job.children.toList()
            setForeground(false)
            assertFalse(online)
            assertNull(station?.ui)
            socket.cancelled.await()
            beforePage = {}
            setForeground(true)
            val fresh = upgrade()
            assertNull(station?.ui)
            fresh.accept()
            val verified = offer()
            gate.release.countDown()
            socket.frame(6) // already cancelled
            oldReads.joinAll()
            assertTrue(online)
            assertSame(verified, station?.ui)
            assertEquals(5L, timeline!!.cursor)
            setForeground(false)
            fresh.cancelled.await()
            assertNull(station?.ui)
            setForeground(true)
            upgrade().accept()
            assertNotSame(verified, offer())
            answerStation(verified, InputDecision.approve)
            until { !busy }
            assertTrue(posts.isEmpty())
        } finally { gate.release.countDown() }
    }

    @Test fun disconnectDuringPostThenLostReplyReconcilesWithoutResending() = detail {
        val socket = upgrade()
        socket.accept()
        val shown = offer()
        val gate = Gate()
        onPost = { gate.hold(); throw IOException("lost recorded response") }
        try {
            answerStation(shown, InputDecision.deny)
            gate.entered.await()
            assertEquals(StationNotice.Sending, station?.ui)
            socket.listener.onFailure(socket, IOException(), null)
            socket.cancelled.await()
            until { !online && station?.ui == null }
            refresh()
            val during = upgrade()
            during.accept()
            until { online }
            assertTrue(busy)
            assertNull(station?.ui)
            events = journal.take(6)
            snapshot = snapshot.copy(latestSeq = 6)
            gate.release.countDown()
            during.cancelled.await()
            val resumed = upgrade(6)
            resumed.accept()
            until { station?.ui == StationNotice.Denied }
            assertFalse(busy)
            assertNull(error)
            assertEquals(1, posts.size)
        } finally { gate.release.countDown() }
    }

    @Test fun uncertainSendStillPendingRequiresNewTapForSameDecisionAndKey() = detail {
        val first = upgrade()
        first.accept()
        val shown = offer()
        onPost = { throw IOException("not recorded") }
        answerStation(shown, InputDecision.deny)
        first.cancelled.await()
        val second = upgrade()
        second.accept()
        val retry = offer()
        assertEquals(InputDecision.deny, retry.retry)
        second.listener.onClosing(second, 1001, "test")
        second.cancelled.await()
        until { !online && station?.ui == null }
        refresh()
        upgrade().accept()
        val fresh = offer()
        answerStation(retry, InputDecision.deny)
        until { !busy }
        answerStation(fresh, InputDecision.approve)
        until { !busy }
        assertEquals(1, posts.size)
        onPost = {}
        answerStation(fresh, InputDecision.deny)
        upgrade().accept()
        until { station?.ui == StationNotice.Unavailable }
        assertEquals(2, posts.size)
        val key = UUID.fromString(posts.first().header("Idempotency-Key"))
        assertEquals(key.toString(), posts.last().header("Idempotency-Key"))
    }

    @Test fun unsupportedQuestionBlocksReopeningAtTheOlderCursor() = detail {
        val socket = upgrade()
        socket.accept()
        val stale = offer()
        val unexpected = event(6, "input.requested", """{"action":"other"}""")
        socket.listener.onMessage(socket, wire.encodeToString(unexpected))
        socket.cancelled.await()
        until { !online && station?.ui == null }
        assertEquals(5L, timeline!!.cursor)
        assertFalse(timeline!!.caughtUp)
        setForeground(false)
        setForeground(true)
        until { connection.startsWith("Missing events.") }
        assertTrue(upgrades.tryReceive().isFailure)
        answerStation(stale, InputDecision.approve)
        until { !busy }
        assertTrue(posts.isEmpty())
    }

    @Test fun scratchDetailIgnoresInputEventsAndNeverStartsVerification() {
        snapshot = snapshot.copy(projectId = "scratch", executionProfileId = "scratch", latestSeq = 3)
        events = journal.take(3)
        detail {
            val socket = upgrade(3)
            socket.accept()
            socket.frame(4)
            socket.frame(5)
            until { online && timeline!!.cursor == 5L }
            assertNull(station)
            assertNull(timeline!!.stationQuestion)
            assertEquals(listOf(0L, 2L), cursors)
            assertTrue(posts.isEmpty())
        }
    }

    @Test fun rejectedUpgradeAndBinaryFrameCloseTheStream() = detail {
        val denied = upgrade()
        denied.listener.onFailure(denied, IOException(), response(denied.request(), 401))
        denied.cancelled.await()
        until { connection.contains("401") }
        assertFalse(online)
        assertNull(station)
        refresh()
        val accepted = upgrade()
        accepted.accept()
        val stale = offer()
        accepted.listener.onMessage(accepted, ByteString.EMPTY)
        accepted.cancelled.await()
        until { !online && station?.ui == null }
        answerStation(stale, InputDecision.deny)
        until { !busy }
        assertTrue(posts.isEmpty())
    }
}
