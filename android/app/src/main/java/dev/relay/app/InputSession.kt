package dev.relay.app

import java.io.IOException
import java.time.Clock
import java.time.Instant
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.jsonPrimitive

internal const val INPUT_PROJECT = "input-demo"
internal const val INPUT_PROFILE = "fixture-confirm"
internal val inputUuid = Regex("[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}")

@Serializable internal enum class InputDecision { approve, deny }
@Serializable internal data class InputAnswer(val runId: String, val decision: InputDecision)

// The only supported question is fixed locally. Never display Pi-supplied dialog text.
data class StationQuestion(
    val agentId: String, val runId: String, val requestId: String, val issued: Instant, val expires: Instant,
) {
    fun current(now: Instant) = now >= issued && now < expires
}

private fun Event.string(key: String) = payload.getValue(key).jsonPrimitive.also { require(it.isString) }.content

internal fun Event.stationQuestion(): StationQuestion {
    require(type == "input.requested" && payload.size == 3 && string("action") == "preview_station")
    val id = string("requestId")
    val issued = Instant.parse(timestamp)
    val expiry = string("expiresAt")
    val expires = Instant.parse(expiry)
    require(inputUuid.matches(id) && expiry.endsWith('Z') && expires > issued && expires <= issued.plusSeconds(30))
    return StationQuestion(agentId, runId, id, issued, expires)
}

/** Fold the actual journal, not the snapshot state. Keep the decision separate from tool/run success. */
private data class InputReplay(
    val timeline: Timeline,
    val previewStarted: Boolean = false,
    val question: StationQuestion? = null,
    val resolution: String? = null,
) {
    fun apply(event: Event): InputReplay {
        val next = timeline.apply(event) // schema, agent, duplicate and gap checks
        if (next === timeline) return this
        require(inputUuid.matches(event.runId))
        if (timeline.cursor == 0L || event.runId != timeline.agent.runId) {
            require(timeline.cursor == 0L || timeline.canFollowUp)
            require(event.type == "state.changed" && next.agent.state == RunState.queued)
            return InputReplay(next)
        }
        require(timeline.settledRun != event.runId)
        val advanced = copy(timeline = next, previewStarted = false)
        return when (event.type) {
            "tool.started" -> advanced.copy(previewStarted = event.string("name") == "station_preview")
            "input.requested" -> {
                require(previewStarted && question == null && next.agent.state == RunState.running)
                advanced.copy(question = requireNotNull(next.stationQuestion))
            }
            "input.resolved" -> {
                require(resolution == null && event.payload.size == 2 && event.string("requestId") == question?.requestId)
                val value = event.string("resolution")
                require(value in setOf("approve", "deny", "expired", "interrupted", "cancelled"))
                advanced.copy(resolution = value)
            }
            else -> advanced
        }
    }
}

/** Headless fixture client, confined to one caller thread, API and open agent. No background sends. */
internal class InputSession(
    private val api: RelayApi, private val agentId: String, private val clock: Clock = Clock.systemUTC(),
) {
    init { require(inputUuid.matches(agentId)) }

    private var replay: InputReplay? = null
    private var offered: StationQuestion? = null
    private var generation = 0L
    private var highWater = 0L
    private var sending = false
    private data class Attempt(
        val question: StationQuestion, val submission: Submission<InputAnswer>, val retryable: Boolean = false,
    )
    private var attempt: Attempt? = null
    val timeline get() = replay?.timeline
    val resolution get() = replay?.resolution
    val pending get() = offered?.takeIf { it.current(clock.instant()) }
    val retryDecision get() = attempt?.takeIf { it.retryable }?.submission?.body?.decision
    val waiting get() = replay?.question != null && resolution == null
    fun remainingMillis(question: StationQuestion) = question.expires.toEpochMilli() - clock.millis()

    fun disconnect() {
        generation++
        offered = null
    }

    // A fresh snapshot and every page's high-water mark must be covered. Publish
    // nothing actionable from an incomplete, regressing or superseded read.
    suspend fun refresh() {
        check(!sending)
        disconnect()
        val ticket = generation
        require(api.health().inputFixture)
        if (ticket != generation) return
        val snapshot = api.agent(agentId)
        if (ticket != generation) return
        require(snapshot.projectId == INPUT_PROJECT && snapshot.executionProfileId == INPUT_PROFILE &&
            snapshot.modelId == "mock/fixture" && snapshot.environmentId == null && inputUuid.matches(snapshot.runId))
        var next = replay ?: InputReplay(Timeline(snapshot.copy(latestSeq = 0)))
        require(snapshot.latestSeq > 0 && snapshot.latestSeq >= highWater)
        highWater = snapshot.latestSeq
        fun checkSnapshot() {
            if (next.timeline.cursor == snapshot.latestSeq) {
                require(next.timeline.agent.runId == snapshot.runId && next.timeline.agent.state == snapshot.state)
            }
        }
        checkSnapshot()
        var pages = 0
        while (next.timeline.cursor < highWater) {
            require(++pages <= 32)
            val after = next.timeline.cursor
            val page = api.events(agentId, after)
            if (ticket != generation) return
            require(page.latestSeq >= highWater)
            highWater = page.latestSeq
            require(page.events.size in 1..50)
            for (event in page.events) {
                next = next.apply(event)
                checkSnapshot()
            }
            if (next.timeline.cursor <= after || next.timeline.cursor > highWater) throw SequenceGap()
        }
        replay = next
        if (next.resolution != null || attempt?.question != next.question) attempt = null
        // Only the last event can be the waiting question. A new display token
        // invalidates even a pre-disconnect click for the same request UUID.
        if (next.timeline.agent.state == RunState.running && next.resolution == null &&
            (attempt == null || attempt?.retryable == true)) {
            offered = next.timeline.stationQuestion?.copy()
        }
    }

    suspend fun answer(shown: StationQuestion, decision: InputDecision) {
        check(!sending && pending === shown)
        val body = InputAnswer(shown.runId, decision)
        // At most one question per run. An uncertain send can only be retried
        // explicitly, after refresh, with the identical decision and key.
        val previous = attempt
        check(previous == null || (previous.retryable && previous.question == shown && previous.submission.body == body))
        val current = Attempt(shown, previous?.submission ?: Submission(body))
        attempt = current
        disconnect()
        sending = true
        try {
            api.answerInput(shown, current.submission)
        } catch (error: IOException) {
            if (error !is HttpFailure) attempt = current.copy(retryable = true)
            throw error
        } finally { sending = false }
    }
}
