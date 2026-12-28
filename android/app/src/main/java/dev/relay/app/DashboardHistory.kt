package dev.relay.app

import androidx.compose.foundation.clickable
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.LazyListState
import androidx.compose.foundation.lazy.itemsIndexed
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import java.time.Instant
import java.time.LocalDate
import java.time.ZoneId
import java.time.format.DateTimeFormatter
import java.time.format.FormatStyle

@Composable
internal fun HistoryList(
    dashboard: Dashboard, state: HistoryState, scroll: LazyListState, online: Boolean, connection: String,
    refresh: () -> Unit, filter: (HistoryFilter) -> Unit, search: (String) -> Unit,
    more: () -> Unit, openCurrent: (String) -> Unit,
) {
    val supported = dashboard.health?.hasHistory == true
    var searching by remember { mutableStateOf(state.search.isNotEmpty()) }
    Header("History") {
        if (supported) {
            if (searching) TextButton(onClick = {
                scroll.requestScrollToItem(0)
                search("")
                searching = false
            }) { Text("Clear") }
            else IconButton(onClick = { scroll.requestScrollToItem(0); searching = true }) {
                Icon(DashboardIcons.Search, contentDescription = "Search titles")
            }
        }
        TextButton(onClick = { scroll.requestScrollToItem(0); refresh() }, enabled = !state.loading) {
            Text(if (online || state.loading) "Refresh" else "Retry")
        }
    }
    if (state.loading) LinearProgressIndicator(Modifier.fillMaxWidth())
    if (!supported) {
        Caption(if (online) "Run history is not offered by this host." else connection,
            Modifier.padding(top = 16.dp), if (online) Muted else Attention)
        return
    }
    val visible = remember(state.runs, state.search) { state.visibleRuns() }
    val zone = ZoneId.systemDefault()
    val today = LocalDate.now(zone)
    LazyColumn(Modifier.fillMaxSize(), state = scroll, contentPadding = PaddingValues(bottom = 16.dp)) {
        item(key = "filters") {
            Column(Modifier.fillMaxWidth().padding(vertical = 8.dp), verticalArrangement = Arrangement.spacedBy(4.dp)) {
                if (!online && !state.loading) Caption(connection, color = Attention)
                if (searching) OutlinedTextField(
                    state.search, search, Modifier.fillMaxWidth(), label = { Text("Search titles") },
                    supportingText = { Text("Searches loaded pages only, on this device.") }, singleLine = true,
                )
                FilterRow(state.filter, filter)
                Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                    ProjectFilter(dashboard, state.filter, filter, Modifier.weight(1f))
                    state.loadedAt?.let {
                        val count = if (state.search.isBlank()) "${state.runs.size}" else "${visible.size} of ${state.runs.size}"
                        val source = if (online) "loaded" else "cached"
                        Caption("$count $source · ${clock(it.toString())}", Modifier.weight(1f, fill = false))
                    }
                }
                Caption("Tap a run to view the current agent. This does not restore the run.")
            }
            HorizontalDivider()
        }
        if (visible.isEmpty() && state.loadedAt != null) item {
            Text(if (state.runs.isEmpty()) "No finished runs for these filters." else "No matching titles on loaded pages.",
                Modifier.padding(vertical = 16.dp))
        }
        itemsIndexed(visible, key = { _, run -> run.id }) { index, run ->
            val created = Instant.parse(run.createdAt).atZone(zone)
            val day = created.toLocalDate()
            if (index == 0 || Instant.parse(visible[index - 1].createdAt).atZone(zone).toLocalDate() != day) {
                val label = when (day) {
                    today -> "Today"
                    today.minusDays(1) -> "Yesterday"
                    else -> day.format(DateTimeFormatter.ofLocalizedDate(FormatStyle.MEDIUM))
                }
                Text(label, Modifier.padding(top = 16.dp).semantics { heading() }, color = Muted,
                    style = MaterialTheme.typography.titleSmall)
            }
            Row(Modifier.fillMaxWidth().clickable(role = Role.Button, onClickLabel = "View current agent") {
                openCurrent(run.agentId)
            }.padding(vertical = 16.dp), horizontalArrangement = Arrangement.spacedBy(12.dp)) {
                Icon(DashboardIcons.Layers, contentDescription = null, tint = Muted)
                Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(4.dp)) {
                    ProjectStatus(dashboard.project(run.projectId), run.state)
                    Text(run.title, maxLines = 3, overflow = TextOverflow.Ellipsis)
                    val elapsed = elapsed(run.createdAt, Instant.parse(run.endedAt))
                    Caption("${dashboard.model(run.modelId)}  ·  ${clock(run.createdAt)}  ·  $elapsed elapsed")
                }
            }
            HorizontalDivider()
        }
        if (state.nextBefore != null) item(key = "more") {
            if (!online && !state.loading) Caption(connection, Modifier.padding(top = 12.dp), Attention)
            OutlinedButton(onClick = more, enabled = !state.loading, modifier = Modifier.fillMaxWidth().padding(top = 12.dp)) {
                Text(when { state.loading -> "Loading…"; online -> "Load more runs"; else -> "Retry loading more" })
            }
        }
    }
}

@Composable
private fun FilterRow(current: HistoryFilter, change: (HistoryFilter) -> Unit) {
    Row(Modifier.fillMaxWidth().horizontalScroll(rememberScrollState()), horizontalArrangement = Arrangement.spacedBy(8.dp)) {
        (listOf(null) + terminalStates).forEach { state ->
            FilterChip(selected = current.state == state, onClick = { change(current.copy(state = state)) },
                label = { Text(state?.label ?: "All") }, shape = CircleShape,
                colors = FilterChipDefaults.filterChipColors(selectedContainerColor = MaterialTheme.colorScheme.primary,
                    selectedLabelColor = MaterialTheme.colorScheme.onPrimary))
        }
    }
}

@Composable
private fun ProjectFilter(dashboard: Dashboard, current: HistoryFilter, change: (HistoryFilter) -> Unit, modifier: Modifier) {
    var expanded by remember { mutableStateOf(false) }
    Box(modifier) {
        OutlinedButton(onClick = { expanded = true }, contentPadding = PaddingValues(horizontal = 16.dp)) {
            Text(current.projectId?.let(dashboard::project) ?: "All projects", Modifier.weight(1f, fill = false),
                maxLines = 2, overflow = TextOverflow.Ellipsis)
            Text("  ▾")
        }
        DropdownMenu(expanded = expanded, onDismissRequest = { expanded = false }) {
            DropdownMenuItem(text = { Text("All projects") }, onClick = {
                expanded = false
                change(current.copy(projectId = null))
            })
            dashboard.availableProjects.forEach { project ->
                DropdownMenuItem(text = { Text(project.name) }, onClick = {
                    expanded = false
                    change(current.copy(projectId = project.id))
                })
            }
        }
    }
}
