package dev.relay.app

import java.util.UUID
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject

internal val wire = Json { ignoreUnknownKeys = true; encodeDefaults = true }

@Serializable
data class Health(val version: Int, val adapter: String) {
    val label get() = if (adapter == "mock") "Mock · test only" else "Pi · fixture tool only"
}

@Serializable
data class Project(val id: String, val name: String, val executionProfileIds: List<String>)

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

@Serializable
data class Launch(val projectId: String, val modelId: String, val prompt: String) {
    val executionProfileId = "scratch"
}

@Serializable
data class FollowUp(val prompt: String)

/** Keep an ambiguous POST retryable without silently turning it into another run. */
class Submission<T>(val body: T, val key: UUID = UUID.randomUUID())

fun <T> Submission<T>?.forRequest(body: T): Submission<T> =
    if (this != null && this.body == body) this else Submission(body)
