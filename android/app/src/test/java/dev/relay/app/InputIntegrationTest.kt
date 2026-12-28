package dev.relay.app

import java.io.IOException
import kotlinx.coroutines.delay
import org.junit.Assert.*
import org.junit.Test

class InputIntegrationTest {
    @Test(timeout = 60_000) fun scriptedPiConfirmationReplay() {
        var answers = 0
        fixtureBridge(Fixture.Input, loseResponse = { request ->
            "/inputs/" in request.url.encodedPath && ++answers == 2
        }) { api ->
            val health = api.health()
            assertTrue(health.inputFixture)
            val projects = api.projects()
            val project = projects.single { it.id == INPUT_PROJECT }
            val launch = Launch(project.id, api.models().single().id, "API prompt only", project.executionProfileIds.single())
            assertTrue(project.accepts(launch))
            assertFalse(Dashboard(projects = projects, health = health).accepts(launch))
            val id = api.launch(Submission(launch)).id
            val session = InputSession(api, id)
            suspend fun awaitTurn(until: () -> Boolean) {
                repeat(30) {
                    session.refresh()
                    if (until()) return
                    delay(200)
                }
                error("Missing fixture transition")
            }
            suspend fun question(): StationQuestion {
                awaitTurn { session.pending != null }
                return checkNotNull(session.pending)
            }
            suspend fun settled(state: RunState, resolution: String) {
                awaitTurn { session.timeline?.canFollowUp == true }
                assertEquals(state, session.timeline!!.agent.state)
                assertEquals(resolution, session.resolution)
                assertNull(session.pending)
            }

            val original = question()
            session.disconnect()
            assertNull(session.pending)
            val fresh = question()
            assertEquals(original, fresh)
            assertTrue(runCatching { session.answer(original, InputDecision.approve) }.exceptionOrNull() is IllegalStateException)
            assertEquals(0, answers)
            session.answer(fresh, InputDecision.approve)
            assertNull(session.pending)
            assertNull(session.resolution) // 204 isn't a result event
            settled(RunState.succeeded, "approve")

            api.followUp(id, Submission(FollowUp("Ask again")))
            val second = question()
            assertNotEquals(original.runId, second.runId)
            assertNotEquals(original.requestId, second.requestId)
            assertTrue(runCatching { session.answer(fresh, InputDecision.approve) }.exceptionOrNull() is IllegalStateException)
            assertTrue(runCatching { session.answer(second, InputDecision.deny) }.exceptionOrNull() is IOException)
            settled(RunState.succeeded, "deny") // reconnect after losing the recorded 204

            api.followUp(id, Submission(FollowUp("Stop while waiting")))
            val third = question()
            api.cancel(id, third.runId)
            settled(RunState.cancelled, "cancelled")
            assertTrue(runCatching { session.answer(third, InputDecision.approve) }.exceptionOrNull() is IllegalStateException)
            assertEquals(2, answers)
            val replay = InputSession(api, id)
            replay.refresh()
            assertEquals(session.timeline, replay.timeline)
            assertEquals("cancelled", replay.resolution)
            assertNull(replay.pending)
        }
    }
}
