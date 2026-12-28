package dev.relay.app

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.Button
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.unit.dp
import androidx.compose.ui.window.Dialog

@Composable
internal fun StationPanel(
    ui: StationUi, history: Timeline, health: Health?, online: Boolean, busy: Boolean,
    answer: (StationOffer, InputDecision) -> Unit,
) {
    if (!online || !history.stationFixture(health)) return
    if (ui is StationNotice) {
        Caption(ui.message, color = Attention)
        return
    }
    if (ui !is StationOffer || !ui.matches(history) || busy) return
    // Never save a confirmation across rotation, disconnection or a new offer.
    key(ui) {
        var reviewing by remember { mutableStateOf(false) }
        val retry = ui.retry != null
        val expiry = "Expires at ${clock(ui.question.expires.toString())}"
        Caption(if (retry) "Response uncertain · $expiry" else "Needs input · $expiry", color = Attention)
        OutlinedButton(onClick = { reviewing = true }, modifier = Modifier.fillMaxWidth()) {
            Text(if (retry) "Review retry" else "Review station question")
        }
        if (reviewing) {
            fun send(choice: InputDecision) {
                reviewing = false
                answer(ui, choice)
            }
            Dialog(onDismissRequest = { reviewing = false }) {
                Surface(shape = MaterialTheme.shapes.large) {
                    Column(Modifier.fillMaxWidth().verticalScroll(rememberScrollState()).padding(24.dp),
                        verticalArrangement = Arrangement.spacedBy(8.dp)) {
                        Text("Show the synthetic station name?", Modifier.semantics { heading() },
                            style = MaterialTheme.typography.titleLarge)
                        Text("Only the scripted test provider can receive the name. This grants no other permission.")
                        Caption(expiry, color = Attention)
                        if (retry) Text("The last attempt is unconfirmed. Only the same decision can be retried.")
                        if (ui.allows(InputDecision.approve)) {
                            Button(onClick = { send(InputDecision.approve) }, modifier = Modifier.fillMaxWidth()) {
                                Text(if (retry) "Retry approval" else "Approve once")
                            }
                        }
                        if (ui.allows(InputDecision.deny)) {
                            OutlinedButton(onClick = { send(InputDecision.deny) }, modifier = Modifier.fillMaxWidth()) {
                                Text(if (retry) "Retry denial" else "Deny")
                            }
                        }
                        TextButton(onClick = { reviewing = false }, modifier = Modifier.fillMaxWidth()) {
                            Text("Not now", color = MaterialTheme.colorScheme.onSurface)
                        }
                    }
                }
            }
        }
    }
}
