package dev.relay.app

import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.material3.*
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.unit.dp

@Composable
internal fun ProjectList(
    dashboard: Dashboard, origin: String, online: Boolean, connection: String, refresh: () -> Unit,
    canPreselect: Boolean, choose: (String) -> Unit, resumeDraft: () -> Unit, host: () -> Unit,
) {
    Header("Projects") { TextButton(onClick = refresh) { Text(if (online) "Refresh" else "Retry") } }
    val projects = dashboard.availableProjects
    LazyColumn(Modifier.fillMaxSize(), contentPadding = PaddingValues(bottom = 16.dp)) {
        item {
            Column(Modifier.padding(top = 12.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
                if (!online) Caption(connection, color = Attention)
                dashboard.refreshed?.let {
                    val prefix = if (online) "Updated" else "Cached"
                    Caption("$prefix ${clock(it.toString())}  ·  Counts cover the first 50 agents only.")
                }
                if (!canPreselect) {
                    Caption("A launch draft is open. Change projects in the form to keep your draft.")
                    OutlinedButton(onClick = resumeDraft, enabled = online, modifier = Modifier.fillMaxWidth()) {
                        Text("Continue draft")
                    }
                } else if (online && projects.isNotEmpty()) Caption("Choose a project to set up a new agent.")
                if (online && projects.isEmpty()) Text("No supported projects offered by this host.")
            }
        }
        items(projects) { project ->
            val active = dashboard.agents.count { it.projectId == project.id && it.state.active }
            Row(Modifier.fillMaxWidth().clickable(enabled = online && canPreselect, role = Role.Button,
                onClickLabel = "New agent in ${project.name}") { choose(project.id) }.padding(vertical = 16.dp),
                verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(16.dp)) {
                Icon(DashboardIcons.Folder, contentDescription = null, tint = Muted)
                Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(4.dp)) {
                    Text(project.name, style = MaterialTheme.typography.titleMedium)
                    Caption(when (project.id) {
                        REVIEW_PROJECT -> "Synthetic review"
                        in publicationProjects -> "Synthetic · local Git only"
                        else -> "Throwaway scratch"
                    })
                    if (dashboard.refreshed != null) {
                        Caption(if (active == 1) "1 active agent" else "$active active agents",
                            color = if (online && active > 0) Healthy else Muted)
                    }
                }
                if (online && canPreselect) Icon(DashboardIcons.Chevron, contentDescription = null, tint = Muted)
            }
            HorizontalDivider()
        }
        item {
            Surface(onClick = host, modifier = Modifier.fillMaxWidth().padding(top = 24.dp),
                shape = MaterialTheme.shapes.medium, border = BorderStroke(1.dp, MaterialTheme.colorScheme.outlineVariant)) {
                Row(Modifier.padding(16.dp), verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(16.dp)) {
                    Icon(DashboardIcons.Host, contentDescription = "Host", tint = Muted)
                    Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(4.dp)) {
                        Text(origin, fontFamily = FontFamily.Monospace, style = MaterialTheme.typography.bodyMedium)
                        dashboard.health?.let { Caption(it.label) }
                    }
                    Icon(DashboardIcons.Chevron, contentDescription = null, tint = Muted)
                }
            }
        }
    }
}
