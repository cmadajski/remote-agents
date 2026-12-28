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
            // Stand in for the live detail with REST reads. The controller must
            // independently verify that cursor and request before offering it.
            val session = InputSession(api, id)
            val control = StationControl(InputSession(api, id))
            fun detail() = checkNotNull(session.timeline)
            suspend fun awaitTurn(until: () -> Boolean) {
                repeat(30) {
                    session.refresh()
                    if (until()) return
                    delay(200)
                }
                error("Missing fixture transition")
            }
            suspend fun question(): StationOffer {
                awaitTurn { session.pending != null }
                control.check(detail(), health)
                return control.ui as StationOffer
            }
            suspend fun settled(state: RunState, resolution: String) {
                awaitTurn { session.timeline?.canFollowUp == true }
                assertEquals(state, session.timeline!!.agent.state)
                assertEquals(resolution, session.resolution)
                assertNull(session.pending)
                control.check(detail(), health)
            }

            val original = question()
            control.invalidate()
            session.disconnect()
            assertNull(session.pending)
            val fresh = question()
            assertEquals(original.question, fresh.question)
            assertFalse(control.answer(original, InputDecision.approve, detail(), health))
            assertEquals(0, answers)
            assertTrue(control.answer(fresh, InputDecision.approve, detail(), health))
            assertEquals(StationNotice.Recorded, control.ui) // 204 isn't a result event
            settled(RunState.succeeded, "approve")
            assertEquals(StationNotice.Approved, control.ui)

            api.followUp(id, Submission(FollowUp("Ask again")))
            val second = question()
            assertNotEquals(original.question.runId, second.question.runId)
            assertNotEquals(original.question.requestId, second.question.requestId)
            assertFalse(control.answer(fresh, InputDecision.approve, detail(), health))
            assertTrue(runCatching { control.answer(second, InputDecision.deny, detail(), health) }.exceptionOrNull() is IOException)
            assertEquals(StationNotice.Unknown, control.ui)
            settled(RunState.succeeded, "deny") // reconnect after losing the recorded 204
            assertEquals(StationNotice.Denied, control.ui)

            api.followUp(id, Submission(FollowUp("Stop while waiting")))
            val third = question()
            control.invalidate()
            api.cancel(id, third.question.runId)
            settled(RunState.cancelled, "cancelled")
            assertEquals(StationNotice.Cancelled, control.ui)
            assertFalse(control.answer(third, InputDecision.approve, detail(), health))
            assertEquals(2, answers)
            val replay = InputSession(api, id)
            replay.refresh()
            assertEquals(session.timeline, replay.timeline)
            assertEquals("cancelled", replay.resolution)
            assertNull(replay.pending)
        }
    }
}
