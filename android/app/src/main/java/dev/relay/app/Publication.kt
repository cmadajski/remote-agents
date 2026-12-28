package dev.relay.app

import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.LazyListScope
import androidx.compose.foundation.lazy.itemsIndexed
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.unit.dp

internal const val PUBLICATION_NOTICE = "Synthetic · real Git on disposable local fixtures only, no external push."

@Composable
internal fun Publication(
    state: PublicationState, online: Boolean, connection: String, busy: Boolean,
    edit: (String) -> Unit, preview: (PublishAction) -> Unit, confirm: (PublicationState) -> Unit,
    refresh: () -> Unit, back: () -> Unit,
) {
    Header("Review local Git", back)
    if (busy) Caption("Recording local decision…", Modifier.padding(vertical = 12.dp), Attention)
    else Connection(connection, online, refresh)
    if (state.loading) LinearProgressIndicator(Modifier.fillMaxWidth().padding(vertical = 8.dp))
    state.stale?.let { Text(it, Modifier.padding(vertical = 16.dp), color = Attention) }
    val status = state.status
    if (!online || !state.fresh || status == null) {
        if (!busy && state.attempt != null) Caption("Confirmation uncertain. Check status before deciding again.", color = Attention)
        state.receipt?.let {
            Caption("Recorded · delivery not checked", color = Attention)
            Code("Receipt tip ${it.localTip}")
        }
        return
    }
    val enabled = state.ready(!busy)
    val view = state.preview
    var confirming by remember(state, enabled) { mutableStateOf(false) }
    if (confirming && enabled && view != null) {
        ConfirmPublication(view, { confirming = false }) {
            confirming = false
            confirm(state)
        }
    }
    // Start each action-specific preview at the top, before any confirmation controls.
    key(status.checkpoint, status.localTip, view?.revision) {
        LazyColumn(Modifier.fillMaxSize(), contentPadding = PaddingValues(vertical = 16.dp),
            verticalArrangement = Arrangement.spacedBy(8.dp)) {
            item {
                Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
                    Text(publicationName(status.projectId), style = MaterialTheme.typography.titleLarge)
                    Caption(PUBLICATION_NOTICE, color = Attention)
                    if (view != null) Text("Preview · ${view.kind.label}", style = MaterialTheme.typography.titleMedium)
                    StatusSummary(status)
                    if (view == null) {
                        state.receipt?.let { ReceiptSummary(it) }
                        if (state.attempt != null) Caption("No matching receipt yet. Review status and preview again. " +
                            "Confirming the identical preview reuses its request key.", color = Attention)
                    } else {
                        Code("Revision ${view.revision}")
                        view.destination?.let {
                            DestinationSummary(it)
                            Text("Existing outgoing commits · ${view.outgoing.size}", style = MaterialTheme.typography.titleMedium)
                        }
                    }
                }
            }
            view?.outgoing?.forEachIndexed { index, commit ->
                item {
                    HorizontalDivider()
                    Text("Commit ${index + 1} of ${view.outgoing.size}", style = MaterialTheme.typography.titleMedium)
                    Code(commit.id)
                    Text(commit.message)
                    Caption(commit.timestamp)
                    Code("Parent ${commit.parent}")
                    Code("Tree ${commit.tree}")
                }
                delta(commit.changes)
            }
            item {
                HorizontalDivider()
                Text(when {
                    view?.changes != null -> "New commit"
                    view?.kind == PublishAction.Keep -> "Changes to retain"
                    else -> "Uncommitted changes"
                }, style = MaterialTheme.typography.titleMedium)
                if (view?.changes != null) Text(view.message)
            }
            delta(view?.changes ?: status.changes)
            if (view == null) {
                if (PublishAction.entries.any { it.commit && it.wire in status.actions }) item {
                    OutlinedTextField(state.message, edit, Modifier.fillMaxWidth(), enabled = enabled,
                        label = { Text("Commit message") }, minLines = 2, maxLines = 5,
                        isError = !state.message.validProposal(),
                        supportingText = { Text("${state.message.length} / 1024 · Plain text required for commits") })
                }
                if (status.actions.isEmpty()) item { Caption("No actions available.", color = Attention) }
                PublishAction.entries.filter { it.wire in status.actions }.forEach { action ->
                    item {
                        OutlinedButton(onClick = { preview(action) }, modifier = Modifier.fillMaxWidth().heightIn(min = 48.dp),
                            enabled = state.request(action, enabled) != null) { Text("Preview · ${action.label}") }
                    }
                }
            } else item {
                Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                    Caption(PUBLICATION_NOTICE, color = Attention)
                    OutlinedButton(onClick = { edit(state.message) }, enabled = enabled, modifier = Modifier.fillMaxWidth()) {
                        Text("Change action or message")
                    }
                    Button(onClick = { confirming = true }, enabled = enabled, modifier = Modifier.fillMaxWidth()) {
                        Text("Confirm · ${view.kind.label}")
                    }
                }
            }
        }
    }
}

private val PublicationPreview.kind get() = checkNotNull(publicationAction(action))

@Composable
private fun StatusSummary(status: PublicationStatus) {
    Code(status.branch)
    Code("Run ${status.runId}")
    // Delivery is a fresh observation of these refs, never inferred from a receipt or action name.
    when (status.status) {
        "pushed" -> Text("Local tip pushed to local fixture", color = Healthy)
        "local_only" -> Text(if (status.localTip == status.base) "Local only · no new commit" else "Local only", color = Attention)
        else -> Text("Remote unknown · inspect before pushing", color = Attention)
    }
    Code("Base ${status.base}")
    Code("Local tip ${status.localTip}")
    val remote = status.remoteTip ?: if (status.status == "remote_unknown") "unknown" else "no branch"
    Code("Remote tip $remote")
    Caption("Verified checkpoint · ${status.timestamp}")
    Code(status.checkpoint)
    if (status.projectId == CODING_PROJECT) {
        Caption("Simulated Python tests · ${status.tests.replace('_', ' ')} (Podman double)", color = Attention)
        if (status.tests != "passed") Caption("Git changes blocked. A fresh successful test is required on this run.")
    } else Caption("Tests: not run", color = Attention)
}

@Composable
private fun ReceiptSummary(receipt: PublicationReceipt) {
    HorizontalDivider()
    Text("Last receipt · ${publicationAction(receipt.action)?.label}", style = MaterialTheme.typography.titleMedium)
    Caption(receipt.recordedAt)
    Code("Receipt tip ${receipt.localTip}")
    Code("Revision ${receipt.revision}")
    when (receipt.status) {
        "kept" -> Caption("Work retained. Return to the agent to send a follow-up.")
        "local_only" -> Caption(if (receipt.destination == null) "Committed locally. No push requested."
            else "Push did not deliver this commit. The local commit was retained.", color = Attention)
        "pushed" -> Caption("Delivered to the local fixture at confirmation.")
        "remote_unknown" -> Caption("Delivery was unknown at confirmation.", color = Attention)
    }
}

@Composable
private fun DestinationSummary(destination: PublicationDestination) {
    Code("Local fixture ${destination.id}")
    Code("Branch ${destination.branch}")
    Code("Expected tip ${destination.expectedTip ?: "new branch"}")
}

private fun LazyListScope.delta(changes: PublicationDelta) {
    item {
        Row(verticalAlignment = Alignment.CenterVertically) {
            Text("${changes.files.size} files changed", Modifier.weight(1f))
            Counts(changes.additions, changes.deletions)
        }
    }
    itemsIndexed(changes.files) { index, file ->
        FileRow(file, initiallyOpen = index == 0)
        HorizontalDivider()
    }
}

@Composable
private fun ConfirmPublication(view: PublicationPreview, dismiss: () -> Unit, confirm: () -> Unit) {
    AlertDialog(
        onDismissRequest = dismiss, title = { Text("${view.kind.label}?") },
        text = {
            Column(Modifier.verticalScroll(rememberScrollState()), verticalArrangement = Arrangement.spacedBy(8.dp)) {
                Caption(PUBLICATION_NOTICE, color = Attention)
                Text(publicationName(view.projectId))
                if (view.projectId == CODING_PROJECT) Caption("Test results are simulated.", color = Attention)
                Code(view.branch)
                Code("Local tip ${view.tip}")
                if (view.kind.commit) Text("Create one commit:\n${view.message}")
                if (view.kind == PublishAction.Keep) Text("Retain work. No commit, push or follow-up.")
                view.destination?.let {
                    val count = view.outgoing.size + if (view.kind.commit) 1 else 0
                    Text("Attempt one push to the local fixture · $count outgoing")
                    DestinationSummary(it)
                }
                Code("Checkpoint ${view.checkpoint}")
                Code("Revision ${view.revision}")
            }
        },
        confirmButton = { TextButton(onClick = confirm) { Text("Confirm action") } },
        dismissButton = { TextButton(onClick = dismiss) { Text("Cancel") } },
    )
}
