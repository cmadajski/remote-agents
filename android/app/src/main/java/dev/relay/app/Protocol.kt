package dev.relay.app

import java.util.UUID
import kotlinx.serialization.EncodeDefault
import kotlinx.serialization.ExperimentalSerializationApi
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject

internal val wire = Json { ignoreUnknownKeys = true; encodeDefaults = true }

@Serializable
data class Health(val version: Int, val adapter: String, val capabilities: List<String> = emptyList()) {
    val label get() = if (adapter == "mock") "Mock · test only" else "Pi · fixture tool only"
    internal fun onlyFixture(name: String) = version == 1 && adapter == "mock" &&
        capabilities.singleOrNull { it.endsWith("_fixture") } == name
    val reviewFixture get() = onlyFixture("review_fixture")
    val publicationFixture get() = onlyFixture("publication_fixture")
    internal val inputFixture get() = onlyFixture("input_fixture") && "replay" in capabilities
}

internal const val REVIEW_PROJECT = "review-demo"
internal val demoProfiles = setOf("demo-read", "demo-write")
internal val demoEnvironments = setOf("python-demo", "assets-demo")

@Serializable
data class Environment(val id: String, val name: String)

@Serializable
data class Project(
    val id: String,
    val name: String,
    val executionProfileIds: List<String>,
    val environments: List<Environment> = emptyList(),
) {
    fun accepts(draft: Launch) = draft.validScope() && draft.projectId == id &&
        draft.executionProfileId in executionProfileIds &&
        (draft.environmentId == null || environments.any { it.id == draft.environmentId })
}

@Serializable
data class Model(val id: String, val name: String)

@Serializable internal class Projects(val projects: List<Project>)
@Serializable internal class Models(val models: List<Model>)
@Serializable internal class Agents(val agents: List<Agent>)
@Serializable internal class Problem(val code: String, val message: String)

@Serializable
enum class RunState {
    queued, starting, running, cancel_requested, succeeded, failed, cancelled, interrupted;

    val canStop get() = this == queued || this == starting || this == running
    val active get() = canStop || this == cancel_requested
    val allowsFollowUp get() = this == succeeded || this == failed || this == cancelled
    val label get() = name.replace('_', ' ').replaceFirstChar { it.uppercase() }
}

@Serializable
data class Agent(
    val id: String,
    val projectId: String,
    val modelId: String,
    val title: String,
    val state: RunState,
    val runId: String,
    val createdAt: String,
    val updatedAt: String,
    val latestSeq: Long,
    val executionProfileId: String = "scratch",
    val environmentId: String? = null,
)

@Serializable
data class Event(
    val schemaVersion: Int,
    val agentId: String,
    val runId: String,
    val seq: Long,
    val timestamp: String,
    val type: String,
    val payload: JsonObject,
)

@Serializable
data class EventPage(val events: List<Event>, val latestSeq: Long)

const val MAX_PROMPT = 8000
fun String.validPrompt() = length in 1..MAX_PROMPT && isNotBlank()

@OptIn(ExperimentalSerializationApi::class)
@Serializable
data class Launch(
    val projectId: String,
    val modelId: String,
    val prompt: String,
    val executionProfileId: String = "scratch",
    // Older v1 scratch hosts reject extra properties, even when null.
    @EncodeDefault(EncodeDefault.Mode.NEVER) val environmentId: String? = null,
) {
    internal fun validScope() = when (projectId) {
        REVIEW_PROJECT -> executionProfileId in demoProfiles && environmentId in demoEnvironments
        INPUT_PROJECT -> executionProfileId == INPUT_PROFILE && environmentId == null && modelId == "mock/fixture"
        CODING_PROJECT -> executionProfileId == CODING_PROFILE &&
            environmentId == CODING_ENVIRONMENT && modelId == PUBLICATION_MODEL
        PUBLICATION_PROJECT -> executionProfileId == PUBLICATION_PROFILE &&
            environmentId == PUBLICATION_ENVIRONMENT && modelId == PUBLICATION_MODEL
        else -> executionProfileId == "scratch" && environmentId == null
    }
}

@Serializable data class CheckpointStatus(val status: String, val id: String?, val timestamp: String?)
@Serializable data class Exclusion(val path: String, val reason: String)

@Serializable
data class FileChange(
    val path: String, val kind: String, val oldMode: String?, val newMode: String?,
    val additions: Int, val deletions: Int, val binary: Boolean, val truncated: Boolean, val diff: String,
)

@Serializable
data class ChangePage(
    val agentId: String, val runId: String, val revision: String,
    val projectId: String, val environmentId: String, val executionProfileId: String,
    val base: String, val branch: String, val tip: String, val destination: String?, val synthetic: Boolean,
    val tests: String, val checkpoint: CheckpointStatus, val excluded: List<Exclusion>,
    val suggestedMessage: String, val totalFiles: Int, val additions: Int, val deletions: Int,
    val canApprove: Boolean, val blockers: List<String>, val files: List<FileChange>,
    val offset: Int, val nextOffset: Int?, val review: ReviewReceipt?,
)

internal val revisionPattern = Regex("[0-9a-f]{64}")
private val unsafeMessage = Regex("""[\x00-\x09\x0b-\x1f\x7f-\x9f\p{Cf}\p{Cs}]""")
internal val reviewDecisions = setOf("approve", "reject", "request_changes", "keep_working")

internal fun String.validProposal() = length <= 1024 && !unsafeMessage.containsMatchIn(this)

@Serializable
data class ReviewRequest(val runId: String, val revision: String, val decision: String, val commitMessage: String) {
    fun valid() = runId.isNotBlank() && revisionPattern.matches(revision) && decision in reviewDecisions &&
        commitMessage.validProposal() && (decision != "approve" || commitMessage.isNotBlank())
}

@Serializable
data class ReviewReceipt(
    val agentId: String, val runId: String, val revision: String,
    val decision: String, val commitMessage: String, val recordedAt: String,
)

@Serializable
data class FollowUp(val prompt: String)

/** Keep an ambiguous POST retryable without silently turning it into another run. */
class Submission<T>(val body: T, val key: UUID = UUID.randomUUID())

fun <T> Submission<T>?.forRequest(body: T): Submission<T> =
    if (this != null && this.body == body) this else Submission(body)
