package dev.relay.app

import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.itemsIndexed
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.stateDescription
import androidx.compose.ui.text.SpanStyle
import androidx.compose.ui.text.buildAnnotatedString
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.withStyle
import androidx.compose.ui.unit.dp

@Composable
internal fun Review(
    state: ReviewState, project: String, online: Boolean, connection: String, busy: Boolean,
    edit: (String) -> Unit, more: () -> Unit, decide: (ReviewState, Decision) -> Unit,
    refresh: () -> Unit, back: () -> Unit,
) {
    Header("Review changes", back)
    if (busy) Caption("Recording decision…", Modifier.padding(vertical = 12.dp), Attention)
    else Connection(connection, online, refresh)
    Caption("Synthetic · review only · no commit or push", color = Attention)
    if (state.loading) LinearProgressIndicator(Modifier.fillMaxWidth().padding(vertical = 8.dp))
    state.stale?.let { Text(it, Modifier.padding(vertical = 16.dp), color = Attention) }
    val page = state.changes ?: return
    val enabled = online && !busy
    // Never carry an open confirmation across a draft, connection or revision change.
    var confirming by remember(state, enabled) { mutableStateOf<Decision?>(null) }
    confirming?.let { decision ->
        AlertDialog(
            onDismissRequest = { confirming = null }, title = { Text("${decision.label}?") },
            text = {
                Column(Modifier.verticalScroll(rememberScrollState()), verticalArrangement = Arrangement.spacedBy(8.dp)) {
                    Text("$project · ${page.branch}")
                    Code("Revision ${page.revision}")
                    if (state.message.isNotEmpty()) Text("Proposed message:\n${state.message}")
                    Text("This records one final decision for this synthetic revision. Work is retained. No commit, push or follow-up.")
                }
            },
            confirmButton = {
                TextButton(enabled = state.request(decision, enabled) != null, onClick = {
                    confirming = null
                    decide(state, decision)
                }) { Text("Record decision") }
            },
            dismissButton = { TextButton(onClick = { confirming = null }) { Text("Cancel") } },
        )
    }
    key(page.revision) {
        LazyColumn(Modifier.fillMaxSize(), contentPadding = PaddingValues(vertical = 16.dp),
            verticalArrangement = Arrangement.spacedBy(8.dp)) {
            item {
                Summary(project, page)
                HorizontalDivider(Modifier.padding(top = 12.dp))
            }
            itemsIndexed(page.files, key = { index, _ -> index }) { index, file ->
                FileRow(file, initiallyOpen = index == 0 && !file.binary)
                HorizontalDivider()
            }
            if (page.nextOffset != null) item {
                OutlinedButton(onClick = more, enabled = enabled && !state.loading, modifier = Modifier.fillMaxWidth()) {
                    Text("Load more files · ${page.files.size} of ${page.totalFiles} shown")
                }
            }
            item(key = "decision") {
                val receipt = page.review
                if (receipt != null) {
                    Text("Recorded · ${Decision.entries.first { it.wire == receipt.decision }.label}",
                        color = Healthy, style = MaterialTheme.typography.titleMedium)
                    Caption(receipt.recordedAt)
                    if (receipt.commitMessage.isNotEmpty()) Text("Proposed message:\n${receipt.commitMessage}")
                    Caption("Work retained. Return to the agent to send a follow-up.")
                } else {
                    DecisionForm(state, page, online, busy, edit) { confirming = it }
                }
            }
        }
    }
}

@Composable
private fun Summary(project: String, page: ChangePage) {
    Column(verticalArrangement = Arrangement.spacedBy(4.dp)) {
        Row(verticalAlignment = Alignment.CenterVertically) {
            Text(project, Modifier.weight(1f), style = MaterialTheme.typography.titleLarge)
            val recorded = page.review != null
            val color = if (recorded) Healthy else Attention
            Surface(shape = MaterialTheme.shapes.small, color = color.copy(alpha = 0.1f)) {
                Caption(if (recorded) "Recorded" else "Pending", Modifier.padding(horizontal = 8.dp, vertical = 4.dp), color)
            }
        }
        Caption("${page.environmentId} · ${profileLabel(page.executionProfileId)}")
        Code("${page.branch} · local only")
        Caption("Tests: ${page.tests.replace('_', ' ')} · Checkpoint: ${page.checkpoint.status}",
            color = if (page.tests == "passed" && page.checkpoint.status == "verified") Healthy else Attention)
        page.checkpoint.timestamp?.let { Caption(it) }
        var showIds by rememberSaveable { mutableStateOf(false) }
        TextButton(onClick = { showIds = !showIds }, contentPadding = PaddingValues(0.dp)) {
            val base = page.base.substringAfter(':').take(10)
            val tip = page.tip.substringAfter(':').take(10)
            Text(if (showIds) "▾  Hide full IDs" else "▸  Base $base · Tip $tip", fontFamily = FontFamily.Monospace)
        }
        if (showIds) {
            Code("Base ${page.base}")
            Code("Tip ${page.tip}")
            Code("Revision ${page.revision}")
            page.checkpoint.id?.let { Code("Checkpoint $it") }
        }
        Caption("Excluded: ${page.excluded.size}")
        page.excluded.forEach { Code("${it.path} · ${it.reason}", Attention) }
        if (!page.canApprove) {
            Caption("Approval blocked", color = Attention)
            page.blockers.forEach { Caption("• ${it.replace('_', ' ')}", color = Attention) }
        }
        Row(Modifier.padding(top = 8.dp), verticalAlignment = Alignment.CenterVertically) {
            Text("${page.totalFiles} files changed", Modifier.weight(1f), style = MaterialTheme.typography.titleMedium)
            Counts(page.additions, page.deletions)
        }
    }
}

@Composable
internal fun Code(value: String, color: Color = Muted) {
    Text(value, style = MaterialTheme.typography.bodyMedium, fontFamily = FontFamily.Monospace, color = color)
}

@Composable
internal fun Counts(added: Int, deleted: Int) {
    Code("+$added  ", Healthy)
    Code("−$deleted", MaterialTheme.colorScheme.error)
}

@Composable
internal fun FileRow(file: FileChange, initiallyOpen: Boolean) {
    var expanded by rememberSaveable { mutableStateOf(initiallyOpen) }
    val flags = listOfNotNull(file.kind, if (file.binary) "binary" else null,
        if (file.truncated) "truncated" else null).joinToString(" · ")
    Row(Modifier.fillMaxWidth().heightIn(min = 56.dp)
        .semantics { stateDescription = if (expanded) "Expanded" else "Collapsed" }
        .clickable(role = Role.Button, onClickLabel = if (expanded) "Collapse diff" else "Expand diff") {
            expanded = !expanded
        }, verticalAlignment = Alignment.CenterVertically) {
        Text(if (expanded) "▾  " else "▸  ")
        Column(Modifier.weight(1f).padding(end = 8.dp)) {
            Text(file.path, fontFamily = FontFamily.Monospace, style = MaterialTheme.typography.bodyMedium)
            Caption(flags, color = if (file.kind == "deleted" || file.binary || file.truncated) Attention else Muted)
        }
        Counts(file.additions, file.deletions)
    }
    if (!expanded) return
    if (file.oldMode != file.newMode) Code("Mode ${file.oldMode ?: "—"} → ${file.newMode ?: "—"}")
    if (file.binary || file.diff.isEmpty()) {
        Caption(if (file.binary) "Binary content not shown." else "No text diff.")
        return
    }
    // Each bounded diff is a single wrapping text node, not a composition per line.
    val removed = MaterialTheme.colorScheme.error
    val diff = remember(file.diff, removed) {
        buildAnnotatedString {
            file.diff.lineSequence().forEachIndexed { index, line ->
                if (index > 0) append('\n')
                val color = when (line.firstOrNull()) {
                    '+' -> Healthy
                    '-' -> removed
                    else -> null
                }
                if (color == null) append(line)
                else withStyle(SpanStyle(color = color, background = color.copy(alpha = 0.12f))) { append(line) }
            }
        }
    }
    Text(diff, Modifier.fillMaxWidth().padding(bottom = 12.dp), style = MaterialTheme.typography.bodyMedium,
        fontFamily = FontFamily.Monospace)
}

@Composable
private fun DecisionForm(
    state: ReviewState, page: ChangePage, online: Boolean, busy: Boolean, edit: (String) -> Unit,
    choose: (Decision) -> Unit,
) {
    val enabled = online && !busy
    Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
        val invalid = !state.message.validProposal()
        OutlinedTextField(
            state.message, edit, Modifier.fillMaxWidth(), enabled = state.editable(enabled),
            label = { Text("Proposed commit message") }, minLines = 2, maxLines = 5, isError = invalid,
            supportingText = { Text("${state.message.length} / 1024 · Required to approve") },
        )
        if (invalid) Caption("Use plain text up to 1024 characters. Line breaks are allowed.", color = Attention)
        if (page.nextOffset != null) Caption("Load all files before approving.", color = Attention)
        if (state.attempt != null && !busy) {
            Caption("No receipt yet. Retrying the same decision and message reuses its request key.", color = Attention)
        }
        Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            DecisionButton(Decision.RequestChanges, state, enabled, choose)
            DecisionButton(Decision.Approve, state, enabled, choose)
        }
        Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            DecisionButton(Decision.Reject, state, enabled, choose)
            DecisionButton(Decision.KeepWorking, state, enabled, choose)
        }
    }
}

@Composable
private fun RowScope.DecisionButton(decision: Decision, state: ReviewState, enabled: Boolean, choose: (Decision) -> Unit) {
    val allowed = state.request(decision, enabled) != null
    val modifier = Modifier.weight(1f).heightIn(min = 48.dp)
    if (decision == Decision.Approve) {
        Button(onClick = { choose(decision) }, modifier = modifier, enabled = allowed) { Text(decision.label) }
    } else {
        OutlinedButton(onClick = { choose(decision) }, modifier = modifier, enabled = allowed) { Text(decision.label) }
    }
}
