package dev.relay.app

import kotlinx.serialization.json.jsonPrimitive

private const val VISIBLE_ENTRIES = 250
private const val MAX_TEXT = 32_768
private fun String.bounded() = if (length <= MAX_TEXT) this else take(MAX_TEXT) + "\n[truncated]"

data class Entry(
    val seq: Long,
    val timestamp: String,
    val label: String,
    val text: String,
    val error: Boolean = false,
    val tool: Boolean = false,
)

class SequenceGap : IllegalStateException()

/** Snapshot high-water mark is NOT a replay cursor. Only contiguous events advance cursor. */
data class Timeline(
    val agent: Agent,
    val cursor: Long = 0,
    val entries: List<Entry> = emptyList(),
    val partial: String = "",
    val settledRun: String? = null,
    val truncated: Boolean = false,
    // A tail hint only. The fixture must independently verify it before offering a decision.
    val stationQuestion: StationQuestion? = null,
    // A page or gap can prove a newer tail exists without giving us its agent state.
    val replayThrough: Long = 0,
) {
    internal val replayTarget get() = maxOf(agent.latestSeq, replayThrough)
    val caughtUp get() = cursor >= replayTarget
    val canFollowUp get() = caughtUp && agent.state.allowsFollowUp && settledRun == agent.runId

    fun snapshot(next: Agent): Timeline {
        require(next.id == agent.id)
        return if (next.latestSeq < agent.latestSeq) this else copy(agent = next)
    }

    fun apply(event: Event): Timeline {
        require(event.schemaVersion == 1 && event.agentId == agent.id && event.seq > 0)
        if (event.seq <= cursor) return this
        if (event.seq != cursor + 1) throw SequenceGap()

        fun field(name: String) = event.payload.getValue(name).jsonPrimitive.content
        fun line(label: String, text: String, error: Boolean = false, tool: Boolean = false) =
            Entry(event.seq, event.timestamp, label, text.bounded(), error, tool)

        var state: RunState? = null
        var settled = settledRun
        var draft = partial
        val entry = when (event.type) {
            "message.delta" -> {
                if (draft.length <= MAX_TEXT) draft = (draft + field("text")).bounded()
                null
            }
            "message.completed" -> {
                draft = "" // Authoritative replacement, not another delta.
                line(if (field("role") == "user") "You" else "Agent", field("text"))
            }
            "tool.started", "tool.finished" -> {
                val status = if (event.type == "tool.started") "started" else field("status")
                line("Tool · $status", "${field("name")}  ·  ${field("toolCallId")}", status == "error", true)
            }
            "error" -> line("Error", field("message"), error = true)
            "state.changed", "run.settled" -> {
                state = RunState.valueOf(field("state"))
                if (event.type == "run.settled") {
                    settled = event.runId
                    draft = ""
                    line("Settled", state.label)
                } else line("State", state.label)
            }
            else -> null // Ignore future v1 activity kinds, but still account for their sequence.
        }

        // During backfill don't roll a newer HTTP snapshot back through earlier runs.
        val next = if (event.seq <= agent.latestSeq) agent else agent.copy(
            state = state ?: if (event.runId == agent.runId) agent.state else RunState.queued,
            runId = event.runId, latestSeq = event.seq, updatedAt = event.timestamp,
        )
        return Timeline(
            agent = next,
            cursor = event.seq,
            entries = if (entry == null) entries else (entries + entry).takeLast(VISIBLE_ENTRIES),
            partial = draft,
            settledRun = settled,
            truncated = truncated || (entry != null && entries.size == VISIBLE_ENTRIES),
            stationQuestion = if (agent.projectId == INPUT_PROJECT && event.type == "input.requested")
                event.stationQuestion() else null,
            replayThrough = if (event.seq < replayThrough) replayThrough else 0,
        )
    }
}
