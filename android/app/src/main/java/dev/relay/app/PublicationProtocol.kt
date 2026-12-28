package dev.relay.app

import java.time.Instant
import kotlinx.serialization.Serializable

internal const val PUBLICATION_PROJECT = "publication-demo"
internal const val PUBLICATION_NAME = "Greetings · local Git demo"
internal const val PUBLICATION_PROFILE = "fixture-edit"
internal const val PUBLICATION_ENVIRONMENT = "local-git"
internal const val PUBLICATION_MODEL = "mock/fixture"
internal const val CODING_PROJECT = "coding-demo"
internal const val CODING_PROFILE = "scripted-edit"
internal const val CODING_ENVIRONMENT = "python-double"
internal const val CODING_NAME = "Answer · scripted Pi test"
internal val publicationProjects = setOf(PUBLICATION_PROJECT, CODING_PROJECT)
internal fun publicationName(id: String) = if (id == CODING_PROJECT) CODING_NAME else PUBLICATION_NAME
internal fun Health.allowsPublication(id: String) = when (id) {
    PUBLICATION_PROJECT -> publicationFixture
    CODING_PROJECT -> adapter == "mock" && "coding_fixture" in capabilities &&
        "publication_fixture" !in capabilities && "review_fixture" !in capabilities
    else -> false
}

private fun validTests(project: String, tests: String) = when (project) {
    PUBLICATION_PROJECT -> tests == "not_run"
    CODING_PROJECT -> tests in setOf("passed", "failed", "not_run")
    else -> false
}

internal enum class PublishAction(val wire: String, val label: String, val commit: Boolean, val push: Boolean) {
    Commit("commit_only", "Commit only", true, false),
    CommitAndPush("commit_and_push", "Commit & push to local fixture", true, true),
    Push("push_existing", "Push existing to local fixture", false, true),
    Keep("keep_working", "Keep working", false, false),
}

internal fun publicationAction(wire: String) = PublishAction.entries.singleOrNull { it.wire == wire }

@Serializable
data class PublicationRequest(val runId: String, val action: String, val message: String) {
    fun valid(): Boolean {
        val kind = publicationAction(action) ?: return false
        return publicationUuid.matches(runId) && if (kind.commit) message.isNotBlank() && message.validProposal()
            else message.isEmpty()
    }
}

@Serializable
data class PublicationConfirmation(val runId: String, val action: String, val message: String, val revision: String) {
    fun valid() = revisionPattern.matches(revision) && PublicationRequest(runId, action, message).valid()
}

@Serializable
data class PublicationStatus(
    val agentId: String, val runId: String, val projectId: String, val synthetic: Boolean,
    val base: String, val branch: String, val localTip: String, val remoteTip: String?, val status: String,
    val checkpoint: String, val timestamp: String, val tests: String, val actions: List<String>,
    val suggestedMessage: String, val changes: PublicationDelta, val lastReceipt: PublicationReceipt?,
)

@Serializable
data class PublicationPreview(
    val agentId: String, val runId: String, val projectId: String, val synthetic: Boolean,
    val base: String, val branch: String, val tip: String, val checkpoint: String, val timestamp: String,
    val tests: String, val revision: String, val action: String, val message: String,
    val destination: PublicationDestination?, val outgoing: List<OutgoingCommit>, val changes: PublicationDelta?,
)

@Serializable
data class PublicationDestination(val id: String, val branch: String, val expectedTip: String?)

@Serializable
data class OutgoingCommit(
    val id: String, val parent: String, val tree: String, val message: String, val timestamp: String,
    val changes: PublicationDelta,
)

@Serializable
data class PublicationDelta(val files: List<FileChange>, val additions: Int, val deletions: Int, val excluded: List<Exclusion>)

@Serializable
data class PublicationReceipt(
    val agentId: String, val runId: String, val projectId: String, val synthetic: Boolean,
    val branch: String, val localTip: String, val checkpoint: String, val revision: String, val action: String,
    val destination: PublicationDestination?, val status: String, val recordedAt: String,
)

internal val publicationUuid = Regex("[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}", RegexOption.IGNORE_CASE)
private val oid = Regex("[0-9a-f]{40}([0-9a-f]{24})?")
private val point = Regex("[0-9]{4}-[0-9a-f]{64}")
private val unsafeDiff = Regex("""[\x00-\x08\x0b-\x1f\x7f-\x9f\p{Cf}\p{Cs}\p{Zl}\p{Zp}]""")
private val modes = setOf("100644", "100755")
private fun String.validTime() = runCatching { Instant.parse(this) }.isSuccess
private fun String.validOid(length: Int) = this.length == length && oid.matches(this)

private fun PublicationDelta.validate() {
    require(excluded.isEmpty() && files.size <= 50 && files.distinctBy { it.path }.size == files.size)
    for (file in files) {
        require(!file.binary && !file.truncated && file.diff.isNotBlank() && file.diff.toByteArray().size <= 8192 &&
            !unsafeDiff.containsMatchIn(file.diff) && file.additions >= 0 && file.deletions >= 0)
        require(file.path.isNotBlank() && file.path.toByteArray().size <= 256 && !unsafeDiff.containsMatchIn(file.path) &&
            file.path.none { it == '\n' || it == '\t' || it == '\\' } &&
            file.path.split('/').none { it.isEmpty() || it == "." || it == ".." })
        require(when (file.kind) {
            "added" -> file.oldMode == null && file.newMode in modes
            "deleted" -> file.oldMode in modes && file.newMode == null
            "modified" -> file.oldMode in modes && file.newMode in modes
            else -> false
        })
    }
    require(files.sumOf { it.additions.toLong() } == additions.toLong() &&
        files.sumOf { it.deletions.toLong() } == deletions.toLong())
}

private fun PublicationDestination?.validate(action: PublishAction, branch: String, length: Int) {
    require((this != null) == action.push)
    if (this != null) require(publicationUuid.matches(id) && this.branch == branch &&
        (expectedTip == null || expectedTip.validOid(length)))
}

internal fun PublicationReceipt.validate(id: String) {
    val kind = requireNotNull(publicationAction(action))
    require(agentId == id && publicationUuid.matches(runId) && projectId in publicationProjects && synthetic &&
        branch == "relay/$id" && point.matches(checkpoint) && oid.matches(localTip) &&
        revisionPattern.matches(revision) && recordedAt.validTime())
    destination.validate(kind, branch, localTip.length)
    require(when (kind) {
        PublishAction.Keep -> status == "kept"
        PublishAction.Commit -> status == "local_only"
        else -> status in setOf("local_only", "remote_unknown", "pushed")
    })
}

internal fun PublicationStatus.validate(id: String) {
    require(agentId == id && publicationUuid.matches(runId) && validTests(projectId, tests) && synthetic &&
        branch == "relay/$id" && point.matches(checkpoint) && timestamp.validTime() &&
        oid.matches(base) && localTip.validOid(base.length) && (remoteTip == null || remoteTip.validOid(base.length)))
    require(when (status) {
        "pushed" -> remoteTip == localTip && localTip != base
        "local_only" -> remoteTip != localTip
        "remote_unknown" -> remoteTip == null
        else -> false
    })
    require(actions.distinct() == actions && actions.all { publicationAction(it) != null } && suggestedMessage.validProposal())
    if (projectId == CODING_PROJECT && tests != "passed") {
        require(actions.all { it == "keep_working" } && (tests != "failed" || actions.isEmpty()))
    }
    changes.validate()
    lastReceipt?.let {
        it.validate(id)
        require(it.projectId == projectId && it.localTip == localTip && it.runId == runId && it.checkpoint == checkpoint)
    }
}

internal fun PublicationPreview.validate(id: String, request: PublicationRequest) {
    val kind = requireNotNull(publicationAction(action))
    require(agentId == id && runId == request.runId && action == request.action && message == request.message &&
        validTests(projectId, tests) && synthetic && branch == "relay/$id" && point.matches(checkpoint) &&
        timestamp.validTime() && tests != "failed" && revisionPattern.matches(revision) &&
        (projectId != CODING_PROJECT || kind == PublishAction.Keep || tests == "passed") &&
        oid.matches(base) && tip.validOid(base.length))
    require((changes != null) == kind.commit)
    changes?.let { require(it.files.isNotEmpty()); it.validate() }
    destination.validate(kind, branch, base.length)
    if (!kind.push) {
        require(outgoing.isEmpty())
        return
    }
    // Every existing commit from the observed destination (or seeded base) through tip, in order.
    require(if (kind.commit) outgoing.size < 32 else outgoing.size in 1..32)
    var parent = destination?.expectedTip ?: base
    val seen = mutableSetOf(base, parent)
    for (commit in outgoing) {
        require(commit.parent == parent && commit.id.validOid(base.length) && seen.add(commit.id) &&
            commit.tree.validOid(base.length) && commit.message.isNotBlank() && commit.message.validProposal() &&
            commit.timestamp.validTime() && commit.changes.files.isNotEmpty())
        commit.changes.validate()
        parent = commit.id
    }
    require(parent == tip)
}
