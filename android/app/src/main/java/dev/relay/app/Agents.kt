package dev.relay.app

import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.LazyListState
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.tooling.preview.Preview
import androidx.compose.ui.unit.dp
import java.time.Duration
import java.time.Instant

internal fun elapsed(created: String, end: Instant?): String = runCatching {
    val seconds = Duration.between(Instant.parse(created), end).seconds
    require(seconds >= 0)
    when {
        seconds >= 3600 -> "${seconds / 3600}h ${seconds / 60 % 60}m"
        seconds >= 60 -> "${seconds / 60}m ${seconds % 60}s"
        else -> "${seconds}s"
    }
}.getOrDefault("—")

@Composable
internal fun ProjectStatus(name: String, state: RunState) {
    // Leave room for the full state at accessibility font sizes.
    if (LocalDensity.current.fontScale > 1.3f) {
        Column(verticalArrangement = Arrangement.spacedBy(4.dp)) {
            Text(name, style = MaterialTheme.typography.titleMedium)
            Status(state)
        }
    } else {
        Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            Text(name, Modifier.weight(1f), style = MaterialTheme.typography.titleMedium)
            Status(state)
        }
    }
}

@Composable
fun AgentList(
    dashboard: Dashboard, origin: String, online: Boolean, connection: String, refresh: () -> Unit,
    settings: () -> Unit, newAgent: () -> Unit, open: (Agent) -> Unit,
    scroll: LazyListState = rememberLazyListState(),
) {
    Header("Relay") { TextButton(onClick = settings) { Text("Settings") } }
    Box(Modifier.fillMaxSize()) {
        LazyColumn(Modifier.fillMaxSize(), state = scroll, contentPadding = PaddingValues(bottom = 88.dp)) {
            item {
                Connection(connection, online, refresh)
                Caption(origin, color = MaterialTheme.colorScheme.primary)
                dashboard.health?.let { Caption(it.label, color = Attention) }
                dashboard.refreshed?.let {
                    val active = dashboard.agents.count { it.state.active }
                    val prefix = if (online) "Updated" else "Cached"
                    Caption("$active active of ${dashboard.agents.size} shown  ·  $prefix ${clock(it.toString())}")
                }
                HorizontalDivider(Modifier.padding(top = 16.dp))
                if (dashboard.agents.isEmpty() && online) Text("No agents yet.", Modifier.padding(top = 24.dp))
            }
            items(dashboard.agents, key = { it.id }) { agent ->
                Column(Modifier.fillMaxWidth().clickable { open(agent) }.padding(vertical = 16.dp),
                    verticalArrangement = Arrangement.spacedBy(6.dp)) {
                    ProjectStatus(dashboard.project(agent.projectId), agent.state)
                    Text(agent.title, maxLines = 2, overflow = TextOverflow.Ellipsis)
                    val end = if (agent.state.active) dashboard.refreshed else runCatching { Instant.parse(agent.updatedAt) }.getOrNull()
                    Caption("${dashboard.model(agent.modelId)}  ·  ${elapsed(agent.createdAt, end)} elapsed")
                }
                HorizontalDivider()
            }
        }
        if (online) FloatingActionButton(
            onClick = newAgent, modifier = Modifier.align(Alignment.BottomEnd).padding(bottom = 16.dp),
            containerColor = MaterialTheme.colorScheme.primary,
        ) { Icon(DashboardIcons.Add, contentDescription = "New agent") }
    }
}

@Composable
internal fun Detail(
    history: Timeline, dashboard: Dashboard, online: Boolean, connection: String, reply: String,
    busy: Boolean, retry: Boolean, error: String?, edit: (String) -> Unit, send: () -> Unit,
    stop: (String) -> Unit, refresh: () -> Unit, back: () -> Unit, review: () -> Unit,
    publication: () -> Unit = {}, fromHistory: Boolean = false,
    station: StationUi? = null, answerStation: (StationOffer, InputDecision) -> Unit = { _, _ -> },
) {
    val agent = history.agent
    var confirming by remember(agent.runId, agent.state.canStop) { mutableStateOf(false) }
    val canStop = online && history.caughtUp && !busy && agent.state.canStop
    Header(dashboard.project(agent.projectId), back) {
        if (agent.state.canStop) OutlinedButton(onClick = { confirming = true }, enabled = canStop) {
            Text("Stop", color = MaterialTheme.colorScheme.error)
        }
    }
    if (confirming) {
        AlertDialog(
            onDismissRequest = { confirming = false }, title = { Text("Stop this run?") },
            text = { Text("Request cancellation of “${agent.title}”? Stopping does not roll back work already done.") },
            confirmButton = {
                TextButton(enabled = canStop, onClick = { confirming = false; stop(agent.runId) }) {
                    Text("Request stop", color = MaterialTheme.colorScheme.error)
                }
            },
            dismissButton = { TextButton(onClick = { confirming = false }) { Text("Keep running") } },
        )
    }
    Row(Modifier.fillMaxWidth().padding(top = 8.dp), verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(8.dp)) {
        Status(agent.state)
        Caption("${dashboard.model(agent.modelId)} · ${dashboard.health?.label.orEmpty()}",
            Modifier.weight(1f))
    }
    Connection(if (fromHistory) "Current agent · $connection" else connection, online, refresh)
    HorizontalDivider()

    val scroll = rememberLazyListState()
    LaunchedEffect(history.cursor) {
        if (scroll.firstVisibleItemIndex <= 1 && scroll.firstVisibleItemScrollOffset == 0) scroll.scrollToItem(0)
    }
    LazyColumn(Modifier.fillMaxSize(), state = scroll, reverseLayout = true,
        contentPadding = PaddingValues(vertical = 12.dp), verticalArrangement = Arrangement.spacedBy(16.dp)) {
        item(key = "actions") {
            Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                if (error != null) Text(error, color = MaterialTheme.colorScheme.error)
                if (agent.projectId == INPUT_PROJECT) {
                    Caption("Synthetic station · test only", color = Attention)
                    if (station != null) StationPanel(station, history, dashboard.health, online, busy, answerStation)
                }
                if (agent.projectId == REVIEW_PROJECT) {
                    Caption("Synthetic · ${agent.environmentId.orEmpty()} · ${profileLabel(agent.executionProfileId)}")
                    if (history.canReview(dashboard.health)) {
                        OutlinedButton(onClick = review, enabled = online && !busy, modifier = Modifier.fillMaxWidth()) {
                            Text("Review changes")
                        }
                    }
                }
                if (agent.projectId in publicationProjects) {
                    Caption(PUBLICATION_NOTICE, color = Attention)
                    if (history.canPublish(dashboard.health)) {
                        OutlinedButton(onClick = publication, enabled = online && !busy, modifier = Modifier.fillMaxWidth()) {
                            Text("Review local Git")
                        }
                    }
                }
                when {
                    agent.projectId in publicationProjects && !agent.publicationFixture(dashboard.health) ->
                        Caption("Local Git demo unavailable.", color = Attention)
                    agent.projectId == INPUT_PROJECT -> Caption("New turns are controlled by the test host.")
                    history.canFollowUp -> {
                        HorizontalDivider()
                        Prompt("Follow-up", reply, !busy, edit, minLines = 1)
                        Button(onClick = send, enabled = online && !busy && reply.validPrompt(),
                            modifier = Modifier.align(Alignment.End)) {
                            Text(if (retry && !busy) "Retry follow-up" else "Send follow-up")
                        }
                    }
                    agent.state == RunState.interrupted -> Caption("Interrupted. This run cannot be resumed.", color = Attention)
                    agent.state == RunState.cancel_requested -> Caption("Cancellation requested. Waiting for settlement…")
                    else -> Caption("Follow-up available after settlement.")
                }
            }
        }
        if (history.partial.isNotEmpty()) item(key = "stream") {
            Column { Caption("Agent · streaming", color = Healthy); Text(history.partial) }
        }
        items(history.entries.asReversed(), key = { it.seq }) { entry -> ActivityLine(entry) }
        item(key = "title") {
            Column {
                Text(agent.title, style = MaterialTheme.typography.titleMedium)
                if (history.truncated) Caption("Showing the last ${history.entries.size} entries.")
            }
        }
    }
}

@Composable
private fun ActivityLine(entry: Entry) {
    val color = when {
        entry.error -> MaterialTheme.colorScheme.error
        entry.label == "Agent" -> MaterialTheme.colorScheme.primary
        else -> Muted
    }
    Column(Modifier.fillMaxWidth(), verticalArrangement = Arrangement.spacedBy(4.dp)) {
        Caption("${entry.label}   ·   ${clock(entry.timestamp)}", color = color)
        if (entry.tool) {
            Surface(shape = MaterialTheme.shapes.small) {
                Text(entry.text, Modifier.fillMaxWidth().padding(12.dp), fontFamily = FontFamily.Monospace)
            }
        } else {
            SelectionContainer { Text(entry.text) }
        }
    }
}

@Preview(widthDp = 380, heightDp = 720)
@Composable
private fun PreviewAgents() {
    val time = "2026-01-02T12:00:00Z"
    val sample = Agent("test", "Scratch", "Fixture", "Exercise the test tool", RunState.running, "r1", time, time, 1)
    val dashboard = Dashboard(listOf(sample, sample.copy(id = "test2", state = RunState.cancelled)),
        Instant.parse(time), Health(1, "mock"))
    RelayTheme {
        Column(Modifier.fillMaxSize()) {
            Column(Modifier.weight(1f).padding(horizontal = 16.dp)) {
                AgentList(dashboard, "https://example.invalid", true, "Online", {}, {}, {}, {})
            }
            DashboardNavigation(Screen.Agents) {}
        }
    }
}
