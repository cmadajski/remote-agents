package dev.relay.app

import java.util.concurrent.CopyOnWriteArrayList
import kotlinx.coroutines.delay
import kotlinx.coroutines.withTimeout
import okhttp3.Request
import org.junit.Assert.*
import org.junit.Test

/** Opt-in: production Android detail state -> Fastify injection -> scripted Pi. */
class InputStreamIntegrationTest {
    @Test(timeout = 60_000) fun scriptedPiFromLiveDetail() {
        val frames = CopyOnWriteArrayList<Event>()
        val writes = CopyOnWriteArrayList<Request>()
        val connection = FixtureConnection { event ->
            check(frames.size < 128)
            frames.add(event)
        }
        fixtureBridge(Fixture.Input, connection = connection, loseResponse = { request ->
            if (request.method == "POST") writes.add(request)
            "/inputs/" in request.url.encodedPath && writes.count { "/inputs/" in it.url.encodedPath } == 2
        }) { api ->
            // Only the harness can launch and follow up. The app handles every decision and Stop.
            val first = api.launch(Submission(Launch(INPUT_PROJECT, "mock/fixture", "API prompt only", INPUT_PROFILE)))
            withTimeout(45_000) {
                val state = RelayState(this, connection) { api }
                suspend fun await(done: () -> Boolean) {
                    withTimeout(12_000) { while (!done()) delay(5) }
                }
                suspend fun question(turn: Agent): StationOffer {
                    await { !state.busy && state.online && state.station?.ui is StationOffer &&
                        state.timeline?.agent?.runId == turn.runId }
                    val shown = state.station!!.ui as StationOffer
                    assertTrue(shown.matches(state.timeline!!))
                    assertNull(shown.retry)
                    assertNull(state.error)
                    return shown
                }
                suspend fun settled(turn: Agent, result: RunState, notice: StationNotice) {
                    await { !state.busy && state.online && state.timeline?.canFollowUp == true &&
                        state.timeline?.agent?.runId == turn.runId && state.station?.ui == notice }
                    assertEquals(result, state.timeline!!.agent.state)
                    assertNull(state.error)
                }
                suspend fun background() {
                    state.setForeground(false)
                    assertNull(state.station?.ui)
                    assertFalse(state.online)
                    await { connection.streams.get() == 0 }
                }
                try {
                    await { state.screen == Screen.Agents }
                    state.open(first)
                    state.setForeground(true)
                    val old = question(first)
                    background()
                    state.setForeground(true)
                    val fresh = question(first)
                    assertNotSame(old, fresh)
                    assertEquals(old.question, fresh.question)
                    state.answerStation(old, InputDecision.approve)
                    await { !state.busy }
                    assertSame(fresh, state.station?.ui)
                    assertEquals(1, writes.size) // launch only
                    state.answerStation(fresh, InputDecision.approve)
                    settled(first, RunState.succeeded, StationNotice.Approved)

                    // These follow-ups start while the monitor is live. Require actual
                    // injected request frames, not just successful REST reconciliation.
                    val second = api.followUp(first.id, Submission(FollowUp("Ask again")))
                    val deny = question(second)
                    assertTrue(frames.any { it.seq == deny.cursor && it.type == "input.requested" &&
                        it.stationQuestion() == deny.question })
                    state.answerStation(deny, InputDecision.deny) // discard the host's recorded 204
                    settled(second, RunState.succeeded, StationNotice.Denied)
                    background()
                    state.setForeground(true)
                    settled(second, RunState.succeeded, StationNotice.Denied)
                    assertEquals(4, writes.size)

                    val third = api.followUp(first.id, Submission(FollowUp("Stop while waiting")))
                    val stop = question(third)
                    assertTrue(frames.any { it.seq == stop.cursor && it.type == "input.requested" &&
                        it.stationQuestion() == stop.question })
                    state.stop(third.runId)
                    settled(third, RunState.cancelled, StationNotice.Cancelled)
                    state.answerStation(stop, InputDecision.approve)
                    await { !state.busy }
                    background()
                    val path = "/api/v1/agents/${first.id}"
                    assertEquals(listOf("/api/v1/agents", "$path/inputs/${fresh.question.requestId}", "$path/messages",
                        "$path/inputs/${deny.question.requestId}", "$path/messages", "$path/cancel"),
                        writes.map { it.url.encodedPath })
                    assertEquals(third.runId, writes.last().header("X-Relay-Run-Id"))
                    val replay = InputSession(api, first.id)
                    replay.refresh()
                    assertEquals("cancelled", replay.resolution)
                    assertEquals(state.timeline!!.cursor, replay.timeline!!.cursor)
                    assertEquals(state.timeline!!.entries, replay.timeline!!.entries)
                } finally { state.setForeground(false) }
            }
        }
    }
}
