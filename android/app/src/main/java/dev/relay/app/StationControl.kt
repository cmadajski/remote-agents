package dev.relay.app

import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import kotlinx.coroutines.delay

internal fun Timeline.stationFixture(health: Health?) = health?.inputFixture == true && caughtUp &&
    agent.projectId == INPUT_PROJECT && agent.executionProfileId == INPUT_PROFILE && agent.environmentId == null &&
    agent.modelId == "mock/fixture" && inputUuid.matches(agent.id) && inputUuid.matches(agent.runId)

internal sealed interface StationUi

// Reference identity matters: a reconnect can return the exact same UUID and deadline.
internal class StationOffer(val question: StationQuestion, val cursor: Long, val retry: InputDecision?) : StationUi {
    fun matches(history: Timeline) = history.agent.id == question.agentId && history.agent.runId == question.runId &&
        history.agent.state == RunState.running && history.caughtUp && history.cursor == cursor &&
        history.stationQuestion == question

    fun allows(choice: InputDecision) = retry == null || choice == retry
}

internal enum class StationNotice(val message: String) : StationUi {
    Checking("Checking the test request…"),
    Sending("Sending your decision…"),
    Recorded("Decision recorded. Waiting for replay…"),
    Unknown("Response uncertain. Refresh to check the decision."),
    Unavailable("Question unavailable. Refresh to check the run."),
    Approved("Approval recorded for the synthetic station name."),
    Denied("Denial recorded for the synthetic station name."),
    Expired("The station question expired."),
    Cancelled("The station question was cancelled."),
    Interrupted("The station question was interrupted."),
}

/** One open detail, main thread. The stream invalidates; only fresh authenticated REST replay arms. */
internal class StationControl(private val session: InputSession) {
    var ui by mutableStateOf<StationUi?>(null)
        private set
    private var generation = 0L

    fun invalidate() {
        generation++
        session.disconnect()
        ui = null
    }

    suspend fun check(history: Timeline, health: Health?) {
        invalidate()
        if (!history.stationFixture(health)) return
        val ticket = generation
        ui = StationNotice.Checking
        session.refresh()
        if (ticket != generation) return
        val verified = session.timeline
        // REST may already know about a resolution or a newer turn that the
        // socket hasn't delivered. Don't attach either to an older detail.
        if (verified == null || verified.cursor != history.cursor || verified.agent.id != history.agent.id ||
            verified.agent.runId != history.agent.runId || verified.agent.state != history.agent.state ||
            verified.stationQuestion != history.stationQuestion) {
            invalidate()
            return
        }
        ui = when (session.resolution) {
            "approve" -> StationNotice.Approved
            "deny" -> StationNotice.Denied
            "expired" -> StationNotice.Expired
            "cancelled" -> StationNotice.Cancelled
            "interrupted" -> StationNotice.Interrupted
            else -> session.pending?.let { StationOffer(it, history.cursor, session.retryDecision) }
                ?: StationNotice.Unavailable.takeIf { session.waiting }
        }
    }

    suspend fun expireWhenDue() {
        val offer = ui as? StationOffer ?: return
        delay(session.remainingMillis(offer.question).coerceAtLeast(0L))
        if (ui === offer) expire()
    }

    private fun expire() {
        invalidate()
        ui = StationNotice.Expired
    }

    suspend fun answer(offer: StationOffer, decision: InputDecision, history: Timeline, health: Health?): Boolean {
        if (ui !== offer || !offer.allows(decision)) return false
        if (!history.stationFixture(health) || !offer.matches(history)) {
            invalidate()
            return false
        }
        if (session.pending !== offer.question) {
            expire()
            return false
        }
        val ticket = generation
        ui = StationNotice.Sending
        try {
            session.answer(offer.question, decision)
            if (ticket == generation) ui = StationNotice.Recorded
        } catch (error: Exception) {
            if (ticket == generation) ui = if (error is HttpFailure) StationNotice.Unavailable else StationNotice.Unknown
            throw error
        }
        return true
    }
}
