package dev.relay.app

import org.junit.Assert.*
import org.junit.Test

class TimelineTest {
    private val time = "2026-01-01T00:00:00Z"
    private val agent = Agent("a", "p", "m", "Title", RunState.running, "r", time, time, 0)

    private fun event(seq: Long, type: String, payload: String, run: String = "r") = wire.decodeFromString<Event>(
        """{"schemaVersion":1,"agentId":"a","runId":"$run","seq":$seq,"timestamp":"$time","type":"$type","payload":$payload}""",
    )
    private fun delta(seq: Long) = event(seq, "message.delta", """{"text":"chunk"}""")

    @Test fun gapThenBackfillAndOverlappingLiveStream() {
        val first = Timeline(agent).apply(delta(1))
        val complete = event(3, "message.completed", """{"role":"assistant","text":"final"}""")
        assertThrows(SequenceGap::class.java) { first.apply(complete) }
        val reconnected = first.snapshot(agent.copy(latestSeq = 3))
        assertEquals(1L, reconnected.cursor)
        assertFalse(reconnected.caughtUp)
        val replay = reconnected.apply(delta(1)).apply(delta(2))
        assertEquals("chunkchunk", replay.partial)
        val live = replay.apply(complete).apply(complete)
        assertEquals("", live.partial)
        assertEquals("final", live.entries.single().text)
        assertEquals(3L, live.cursor)
        assertTrue(live.caughtUp)
    }

    @Test fun requiresSettlementForCurrentRunAndNeverAllowsInterrupted() {
        for (state in RunState.entries) {
            val payload = """{"state":"$state"}"""
            val last = Timeline(agent).apply(event(1, "state.changed", payload))
            assertFalse(last.canFollowUp)
            val settled = last.apply(event(2, "run.settled", payload))
            assertEquals(state in listOf(RunState.succeeded, RunState.failed, RunState.cancelled), settled.canFollowUp)
            val next = settled.apply(event(3, "state.changed", """{"state":"queued"}""", run = "r2"))
            assertFalse(next.canFollowUp)
            assertEquals("r2", next.agent.runId)
            assertEquals(next, next.snapshot(settled.agent))
        }
    }

    @Test fun historicalSettlementCannotRegressNewRun() {
        val current = agent.copy(runId = "new", latestSeq = 2)
        val replay = Timeline(current).apply(event(1, "run.settled", """{"state":"succeeded"}"""))
        assertEquals(current, replay.agent)
        assertFalse(replay.canFollowUp)
        assertThrows(IllegalArgumentException::class.java) { replay.apply(delta(2).copy(agentId = "other")) }
        assertThrows(IllegalArgumentException::class.java) { replay.apply(delta(2).copy(schemaVersion = 2)) }
    }

    @Test fun toolAndErrorActivityPreservedWithAuthoritativeMessage() {
        val timeline = Timeline(agent).apply(delta(1))
            .apply(event(2, "tool.started", """{"name":"fixture","toolCallId":"t"}"""))
            .apply(event(3, "tool.finished", """{"name":"fixture","toolCallId":"t","status":"error"}"""))
            .apply(event(4, "error", """{"message":"failed"}"""))
            .apply(event(5, "message.completed", """{"role":"user","text":"hello"}"""))
        assertEquals("", timeline.partial)
        assertEquals(4, timeline.entries.size)
        assertTrue(timeline.entries[0].tool)
        assertTrue(timeline.entries[1].error)
        assertEquals("failed", timeline.entries[2].text)
        assertEquals("You", timeline.entries[3].label)
    }
}
