package dev.relay.app

import java.time.Instant
import java.util.UUID
import kotlinx.serialization.Serializable

internal val Health.hasHistory get() = "history" in capabilities
internal val Health.hasMetrics get() = "host_metrics" in capabilities

@Serializable
data class HistoryRun(
    val id: String, val agentId: String, val projectId: String, val modelId: String,
    val title: String, val state: RunState, val createdAt: String, val startedAt: String?, val endedAt: String,
)

@Serializable
data class HistoryPage(val runs: List<HistoryRun>, val nextBefore: String?)

@Serializable
data class HostMetrics(
    val sampledAt: String, val adapter: String, val piVersion: String?,
    val active: Int, val queued: Int, val capacity: Int, val cpuPercent: Double?,
    val memory: ByteUsage?, val disk: ByteUsage?,
)

@Serializable
data class ByteUsage(val totalBytes: Long, val availableBytes: Long) {
    val usedBytes get() = totalBytes - availableBytes
    val usedFraction get() = usedBytes.toDouble() / totalBytes
}

private const val HISTORY_LIMIT = 25
private val cursor = Regex("[1-9][0-9]*")

internal val terminalStates = listOf(RunState.succeeded, RunState.failed, RunState.cancelled, RunState.interrupted)

internal data class HistoryFilter(val state: RunState? = null, val projectId: String? = null) {
    init {
        require(state == null || state in terminalStates)
        require(projectId == null || projectId.isNotBlank())
    }
}

// Keep the cursor as a decimal string. Search text is local and never enters a URL.
internal suspend fun RelayApi.history(health: Health, filter: HistoryFilter, before: String?): HistoryPage? {
    if (!health.hasHistory) return null
    require(before == null || cursor.matches(before))
    val query = buildMap {
        put("limit", HISTORY_LIMIT.toString())
        if (before != null) put("before", before)
        filter.state?.let { put("state", it.name) }
        filter.projectId?.let { put("projectId", it) }
    }
    val page = dashboardGet<HistoryPage>("history", query)
    require(page.runs.size <= HISTORY_LIMIT && page.runs.distinctBy { it.id }.size == page.runs.size)
    page.nextBefore?.let { require(page.runs.isNotEmpty() && cursor.matches(it) && it != before) }
    for (run in page.runs) {
        require(UUID.fromString(run.id).toString().equals(run.id, ignoreCase = true))
        require(run.agentId.isNotBlank() && run.projectId.isNotBlank() && run.modelId.isNotBlank())
        require(run.state in terminalStates && (filter.state == null || filter.state == run.state))
        require(filter.projectId == null || filter.projectId == run.projectId)
        Instant.parse(run.createdAt)
        run.startedAt?.let { Instant.parse(it) }
        Instant.parse(run.endedAt)
    }
    return page
}

internal suspend fun RelayApi.host(health: Health): HostMetrics? {
    if (!health.hasMetrics) return null
    val sample = dashboardGet<HostMetrics>("host")
    Instant.parse(sample.sampledAt)
    require(sample.adapter in setOf("mock", "pi") && sample.adapter == health.adapter)
    require(sample.active >= 0 && sample.queued >= 0 && sample.capacity >= 0)
    sample.cpuPercent?.let { require(it in 0.0..100.0) }
    for (usage in listOfNotNull(sample.memory, sample.disk)) {
        require(usage.totalBytes > 0 && usage.availableBytes in 0L..usage.totalBytes)
    }
    return sample
}
