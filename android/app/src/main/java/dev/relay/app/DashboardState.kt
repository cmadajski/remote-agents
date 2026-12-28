package dev.relay.app

import java.time.Instant

enum class Screen(val tabLabel: String? = null) {
    Loading, Settings, Agents("Agents"), Projects("Projects"), History("History"), Host("Host"),
    NewAgent, Detail, Review, Publication;

    val isTab get() = tabLabel != null

    internal fun backTo(root: Screen) = when {
        this == Review || this == Publication -> Detail
        isTab -> Agents
        else -> root
    }
}

// Only replace an untouched project selection. A draft (including a pending retry)
// must be reopened as-is; scope changes belong in the launch form.
internal fun Launch.canPreselect(pending: Boolean) = !pending && this == Launch("", "", "").chooseProject(projectId)

internal enum class HistoryRead { Resume, Latest, More }

/** In-memory snapshot. Back and rotation retain the loaded pages, filter and local search. */
internal data class HistoryState(
    val filter: HistoryFilter = HistoryFilter(),
    val search: String = "",
    val runs: List<HistoryRun> = emptyList(),
    val nextBefore: String? = null,
    val loadedAt: Instant? = null,
    val loading: Boolean = false,
) {
    fun filtered(next: HistoryFilter) = if (filter == next) this else HistoryState(next, search)

    fun visibleRuns(): List<HistoryRun> {
        val query = search.trim()
        return if (query.isEmpty()) runs else runs.filter { it.title.contains(query, ignoreCase = true) }
    }

    fun merge(page: HistoryPage, before: String?, now: Instant): HistoryState {
        if (before == null) return copy(runs = page.runs, nextBefore = page.nextBefore, loadedAt = now)
        require(before == nextBefore)
        val incoming = page.runs.mapTo(mutableSetOf()) { it.id }
        require(runs.none { it.id in incoming })
        return copy(runs = runs + page.runs, nextBefore = page.nextBefore)
    }
}
