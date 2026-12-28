package dev.relay.app

import androidx.compose.foundation.layout.*
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.text.input.TextFieldState
import androidx.compose.foundation.text.input.TextObfuscationMode
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Modifier
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.unit.dp

@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun Settings(
    savedOrigin: String?, busy: Boolean, error: String?, connect: (String, String) -> Unit,
    forget: () -> Unit, back: () -> Unit,
) {
    var host by remember(savedOrigin) { mutableStateOf(savedOrigin ?: tailnetOrigin.orEmpty()) }
    // No rememberSaveable, SavedStateHandle, autofilled previous secret or URL credentials.
    val secret = remember(savedOrigin, host) { TextFieldState() }
    val validHost = parseOrigin(host) != null
    Header(if (savedOrigin == null) "Connect Relay" else "Settings", if (savedOrigin != null) back else null)
    Column(Modifier.verticalScroll(rememberScrollState()).padding(vertical = 16.dp),
        verticalArrangement = Arrangement.spacedBy(16.dp)) {
        Text("Private host", style = MaterialTheme.typography.titleMedium)
        Caption("Enter a trusted HTTPS origin only, without an API path or credentials.")
        if (tailnetOrigin != null) {
            Caption("This build also allows $tailnetOrigin via Tailscale only. HTTP has no TLS. Verify the IP and keep Tailscale connected.", color = Attention)
        }
        OutlinedTextField(
            host, { host = it }, Modifier.fillMaxWidth(), enabled = !busy, singleLine = true,
            label = { Text("Host origin") }, keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Uri),
            isError = host.isNotEmpty() && !validHost,
        )
        OutlinedSecureTextField(
            state = secret, modifier = Modifier.fillMaxWidth(), enabled = !busy,
            label = { Text("Relay token") }, textObfuscationMode = TextObfuscationMode.Hidden,
        )
        Caption("Use your Relay access token, not a provider key. A successful health check saves the connection with Android Keystore encryption.")
        if (error != null) Text(error, color = MaterialTheme.colorScheme.error)
        Button(
            onClick = { connect(host, secret.text.toString()) }, modifier = Modifier.fillMaxWidth(),
            enabled = !busy && validHost && validToken(secret.text.toString()),
        ) { Text(if (busy) "Working…" else "Test & save") }
        if (savedOrigin != null || error != null) {
            HorizontalDivider()
            if (savedOrigin != null) Text("Saved: $savedOrigin", fontFamily = FontFamily.Monospace)
            Caption("Forgetting removes the local connection and drafts. It does not stop agents or revoke access on the host.")
            OutlinedButton(onClick = forget, enabled = !busy) {
                Text("Forget connection", color = MaterialTheme.colorScheme.error)
            }
        }
    }
}

@Composable
private fun Selector(label: String, options: List<Pair<String, String>>, selected: String, enabled: Boolean, select: (String) -> Unit) {
    var expanded by remember { mutableStateOf(false) }
    Column {
        Caption(label)
        Box {
            OutlinedButton(
                onClick = { expanded = true }, enabled = enabled && options.isNotEmpty(),
                modifier = Modifier.fillMaxWidth().heightIn(min = 56.dp), shape = MaterialTheme.shapes.small,
            ) {
                Text(options.find { it.first == selected }?.second ?: "Choose ${label.lowercase()}", Modifier.weight(1f))
                Text("▾")
            }
            DropdownMenu(expanded = expanded, onDismissRequest = { expanded = false }) {
                options.forEach { (id, name) ->
                    DropdownMenuItem(text = { Column { Text(name); if (id != name) Caption(id) } }, onClick = {
                        select(id)
                        expanded = false
                    })
                }
            }
        }
    }
}

@Composable
fun Prompt(label: String, value: String, enabled: Boolean, change: (String) -> Unit, minLines: Int) {
    OutlinedTextField(
        value, change, Modifier.fillMaxWidth(), enabled = enabled, label = { Text(label) },
        minLines = minLines, maxLines = minLines + 3, isError = value.length > MAX_PROMPT,
        supportingText = { Text("${value.length} / $MAX_PROMPT") },
    )
}

internal fun Launch.chooseProject(id: String) = when (id) {
    projectId -> this
    CODING_PROJECT -> copy(projectId = id, executionProfileId = CODING_PROFILE,
        environmentId = CODING_ENVIRONMENT, modelId = PUBLICATION_MODEL)
    PUBLICATION_PROJECT -> copy(projectId = id, executionProfileId = PUBLICATION_PROFILE,
        environmentId = PUBLICATION_ENVIRONMENT, modelId = PUBLICATION_MODEL)
    else -> copy(projectId = id, executionProfileId = if (id == REVIEW_PROJECT) "" else "scratch", environmentId = null)
}

internal fun profileLabel(id: String) = when (id) {
    "demo-read" -> "Demo read · no edits"
    "demo-write" -> "Demo write · simulated edits"
    else -> id
}

@Composable
fun NewAgent(
    dashboard: Dashboard, origin: String, online: Boolean, connection: String, draft: Launch,
    busy: Boolean, retry: Boolean, error: String?, edit: (Launch) -> Unit, launch: () -> Unit,
    refresh: () -> Unit, back: () -> Unit,
) {
    Header("New agent", back)
    Column(Modifier.verticalScroll(rememberScrollState()).padding(bottom = 16.dp),
        verticalArrangement = Arrangement.spacedBy(12.dp)) {
        Connection(connection, online, refresh)
        Text(origin, fontFamily = FontFamily.Monospace, style = MaterialTheme.typography.bodyMedium)
        val projects = dashboard.availableProjects
        val demo = projects.find { it.id == draft.projectId && it.id == REVIEW_PROJECT }
        Caption(dashboard.health?.label.orEmpty(), color = Attention)
        if (online && (projects.isEmpty() || dashboard.models.isEmpty())) {
            Text("The host must offer a supported project and a model.")
        }
        Selector("Project", projects.map { it.id to it.name }, draft.projectId, !busy) {
            edit(draft.chooseProject(it))
        }
        if (demo != null) {
            Caption("Synthetic review only. No real files, commands, commits or pushes.", color = Attention)
            Selector("Environment", demo.environments.map { it.id to it.name }, draft.environmentId.orEmpty(), !busy) {
                edit(draft.copy(environmentId = it))
            }
            Selector("Profile", demo.executionProfileIds.map { it to profileLabel(it) }, draft.executionProfileId, !busy) {
                edit(draft.copy(executionProfileId = it))
            }
        } else if (draft.projectId == PUBLICATION_PROJECT && projects.any { it.id == PUBLICATION_PROJECT }) {
            Caption(PUBLICATION_NOTICE, color = Attention)
            Caption("Fixed greeting edits · $PUBLICATION_ENVIRONMENT · $PUBLICATION_PROFILE")
            Caption("The prompt is saved, not run. The first turn edits a greeting, adds a visits file and removes an old sample.")
        } else if (draft.projectId == CODING_PROJECT && projects.any { it.id == CODING_PROJECT }) {
            Caption(PUBLICATION_NOTICE, color = Attention)
            Caption("Scripted Pi · $CODING_ENVIRONMENT · $CODING_PROFILE")
            Caption("Fixed example with simulated tests. No live inference or real container.")
        } else if (draft.projectId == REVIEW_PROJECT || draft.projectId in publicationProjects) {
            Caption("Demo unavailable. Choose another project.", color = Attention)
        } else {
            Caption("Throwaway scratch. No writable project workspace.")
        }
        val models = dashboard.models.filter { draft.projectId !in publicationProjects || it.id == PUBLICATION_MODEL }
        Selector("Model", models.map { it.id to it.name }, draft.modelId, !busy) {
            edit(draft.copy(modelId = it))
        }
        Prompt("Prompt", draft.prompt, !busy, { edit(draft.copy(prompt = it)) }, minLines = 4)
        if (dashboard.health?.adapter == "pi") {
            Caption("Prompts may leave the host and incur provider charges. Do not include secrets.")
        }
        if (error != null) Text(error, color = MaterialTheme.colorScheme.error)
        if (retry) Caption("Retry reuses the same request key. Editing the request starts a different task.")
        Button(onClick = launch, enabled = online && !busy && dashboard.accepts(draft),
            modifier = Modifier.fillMaxWidth().heightIn(min = 48.dp)) {
            Text(when { busy -> "Launching…"; retry -> "Retry launch"; else -> "Launch agent" })
        }
    }
}
