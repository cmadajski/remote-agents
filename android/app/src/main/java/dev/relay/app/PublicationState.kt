package dev.relay.app

internal fun Agent.publicationFixture(health: Health?) = health?.allowsPublication(projectId) == true &&
    Launch(projectId, modelId, "", executionProfileId, environmentId).validScope() &&
    publicationUuid.matches(id) && publicationUuid.matches(runId)

// A failed scripted turn can be inspected, but never acted upon.
internal fun Timeline.canPublish(health: Health?) = agent.publicationFixture(health) && canFollowUp &&
    (agent.state == RunState.succeeded || (agent.projectId == CODING_PROJECT && agent.state == RunState.failed))

internal const val STALE_PUBLICATION = "Publication changed. Refresh and preview the current action again."

/** Scoped to the open agent. Only a status read can restore freshness; no read restores a preview. */
internal data class PublicationState(
    val status: PublicationStatus? = null,
    val message: String = "",
    val preview: PublicationPreview? = null,
    val fresh: Boolean = false,
    val loading: Boolean = false,
    val stale: String? = null,
    val attempt: Submission<PublicationConfirmation>? = null,
    val receipt: PublicationReceipt? = null,
) {
    fun invalidate() = copy(fresh = false, loading = false, preview = null)

    fun checked(agent: Agent, current: PublicationStatus): PublicationState {
        if (current.agentId != agent.id || current.runId != agent.runId || current.projectId != agent.projectId ||
            (agent.state != RunState.succeeded && current.actions.isNotEmpty())) {
            return PublicationState(stale = STALE_PUBLICATION)
        }
        val last = current.lastReceipt?.takeIf { it.runId == agent.runId }
        val pending = attempt?.takeIf {
            status?.agentId == current.agentId && it.body.runId == current.runId &&
                !(last?.revision == it.body.revision && last.action == it.body.action)
        }
        return PublicationState(current, if (status == current) message else current.suggestedMessage,
            fresh = true, stale = stale, attempt = pending, receipt = last)
    }

    fun ready(enabled: Boolean) = enabled && fresh && !loading && stale == null && status != null

    fun request(action: PublishAction, enabled: Boolean): PublicationRequest? {
        val view = status ?: return null
        if (!ready(enabled) || preview != null || action.wire !in view.actions) return null
        if (view.projectId == CODING_PROJECT && view.tests != "passed" && action != PublishAction.Keep) return null
        if (action.commit && view.changes.files.isEmpty()) return null
        if (action.push && view.status == "remote_unknown") return null
        if (action == PublishAction.Push && (view.changes.files.isNotEmpty() || view.status == "pushed" ||
                view.localTip == view.base)) return null
        return PublicationRequest(view.runId, action.wire, if (action.commit) message else "").takeIf { it.valid() }
    }

    fun reviewed(request: PublicationRequest, result: PublicationPreview): PublicationState {
        val view = status ?: return PublicationState(stale = STALE_PUBLICATION)
        val action = requireNotNull(publicationAction(request.action))
        val ready = copy(loading = false)
        if (ready.request(action, true) != request || result.agentId != view.agentId || result.runId != view.runId ||
            result.projectId != view.projectId || result.base != view.base || result.branch != view.branch ||
            result.tip != view.localTip || result.checkpoint != view.checkpoint || result.timestamp != view.timestamp ||
            result.tests != view.tests || result.action != request.action || result.message != request.message ||
            (action.commit && result.changes != view.changes) ||
            (action.push && (result.destination == null || result.destination.expectedTip != view.remoteTip))) {
            return PublicationState(stale = STALE_PUBLICATION)
        }
        return ready.copy(preview = result)
    }

    // Confirm the exact displayed preview, not a newly assembled action or a previous dialog.
    fun submission(confirmed: PublicationState, enabled: Boolean): Submission<PublicationConfirmation>? {
        val view = preview ?: return null
        if (this !== confirmed || !ready(enabled)) return null
        val body = PublicationConfirmation(view.runId, view.action, view.message, view.revision)
        return attempt.forRequest(body)
    }

    fun recorded(view: PublicationPreview, result: PublicationReceipt): PublicationState {
        // RelayApi checked agent, run, action and revision. Also bind the receipt to the displayed target.
        require(result.projectId == view.projectId && result.checkpoint == view.checkpoint && result.destination == view.destination &&
            result.localTip.length == view.tip.length && (result.localTip != view.tip) == (view.changes != null))
        return invalidate().copy(attempt = null, receipt = result)
    }

    fun conflict(code: String?): PublicationState {
        val reason = when (code) {
            "inspection_required" -> "Host inspection required. Do not retry a Git action. Refresh to check status."
            "publication_blocked" -> "Publication blocked. Refresh and check the current run."
            "key_conflict" -> "Request key conflict. Refresh and check the receipt before previewing again."
            "unconfirmed" -> "Outcome uncertain. No receipt found for this key. Refresh and check status before a new preview."
            "invalid" -> "Invalid request. Refresh and use a plain, non-sensitive commit message."
            else -> STALE_PUBLICATION
        }
        // An unavailable status read is not evidence that the preceding confirmation failed.
        val next = if (code == "inspection_required" || code == "busy") invalidate() else PublicationState()
        return next.copy(stale = reason)
    }
}
