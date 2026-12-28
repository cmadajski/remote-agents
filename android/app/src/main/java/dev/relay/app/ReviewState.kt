package dev.relay.app

internal fun Timeline.canReview(health: Health?) = health?.reviewFixture == true &&
    agent.projectId == REVIEW_PROJECT && agent.executionProfileId in demoProfiles &&
    agent.environmentId in demoEnvironments && agent.state == RunState.succeeded && canFollowUp

internal enum class Decision(val wire: String, val label: String) {
    Approve("approve", "Approve"),
    Reject("reject", "Reject"),
    RequestChanges("request_changes", "Request changes"),
    KeepWorking("keep_working", "Keep working"),
}

internal const val STALE_REVIEW = "This review is stale. Refresh and review the current changes before deciding again."

/** In-memory only, scoped to one open detail. Changes holds the contiguous prefix loaded so far. */
internal data class ReviewState(
    val changes: ChangePage? = null,
    val message: String = "",
    val loading: Boolean = false,
    val stale: String? = null,
    val attempt: Submission<ReviewRequest>? = null,
) {
    // RelayApi checks the wire bounds and individual page. Check the timeline binding and
    // consistency across requests here; never splice revisions or lose a recorded decision.
    fun merge(agent: Agent, page: ChangePage): ReviewState {
        if (stale != null) return this
        if (page.agentId != agent.id || page.runId != agent.runId || page.projectId != agent.projectId ||
            page.environmentId != agent.environmentId || page.executionProfileId != agent.executionProfileId
        ) return ReviewState(stale = STALE_REVIEW)

        val current = changes
        val first = page.offset == 0
        if (current == null || page.revision != current.revision) {
            if (!first) return ReviewState(stale = STALE_REVIEW)
            require(page.files.distinctBy { it.path }.size == page.files.size)
            return ReviewState(page, page.review?.commitMessage ?: page.suggestedMessage)
        }
        require(current.copy(files = page.files, offset = page.offset, nextOffset = page.nextOffset,
            review = page.review) == page)
        val files = if (first) {
            // Foreground refresh: revalidate the prefix without dropping loaded pages or drafts.
            require(current.files.take(page.files.size) == page.files)
            current.files
        } else {
            require(page.offset == current.nextOffset && page.offset == current.files.size)
            (current.files + page.files).also { require(it.distinctBy { file -> file.path }.size == it.size) }
        }
        val receipt = page.review ?: current.review
        require(current.review == null || current.review == receipt)
        return copy(
            changes = current.copy(files = files, nextOffset = if (first) current.nextOffset else page.nextOffset,
                review = receipt),
            message = receipt?.commitMessage ?: message, loading = false,
            attempt = if (receipt == null) attempt else null,
        )
    }

    fun editable(online: Boolean) = online && !loading && stale == null && changes != null && changes.review == null

    fun request(decision: Decision, online: Boolean): ReviewRequest? {
        val page = changes ?: return null
        if (!editable(online)) return null
        if (decision == Decision.Approve &&
            (!page.canApprove || page.nextOffset != null || page.files.size != page.totalFiles)) return null
        return ReviewRequest(page.runId, page.revision, decision.wire, message).takeIf { it.valid() }
    }

    // The dialog confirms this exact in-memory view, not just a decision name.
    fun submission(confirmed: ReviewState, decision: Decision, online: Boolean): Submission<ReviewRequest>? {
        if (confirmed !== this) return null
        return request(decision, online)?.let { attempt.forRequest(it) }
    }

    fun conflict(code: String?) = ReviewState(stale = when (code) {
        "already_reviewed" -> "A decision was already recorded. Refresh to see the receipt."
        "approval_blocked" -> "Approval is blocked. Refresh to check the current review."
        "not_ready" -> "Review requires a successful settled run. Return to the agent to check its status."
        "key_conflict" -> "Request key conflict. Refresh and check the review before deciding again."
        else -> STALE_REVIEW
    })
}
