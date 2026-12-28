package dev.relay.app

import android.os.Bundle
import android.view.WindowManager
import androidx.activity.ComponentActivity
import androidx.activity.SystemBarStyle
import androidx.activity.compose.BackHandler
import androidx.activity.compose.setContent
import androidx.activity.enableEdgeToEdge
import androidx.activity.viewModels
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.*
import androidx.compose.runtime.Composable
import androidx.compose.runtime.key
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import java.time.Instant
import java.time.ZoneId
import java.time.format.DateTimeFormatter

class MainActivity : ComponentActivity() {
    private val relay: RelayViewModel by viewModels()

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        window.addFlags(WindowManager.LayoutParams.FLAG_SECURE)
        enableEdgeToEdge(SystemBarStyle.dark(0), SystemBarStyle.dark(0))
        setContent { RelayTheme { Relay(relay.state) } }
    }

    override fun onStart() {
        super.onStart()
        relay.state.setForeground(true)
    }

    override fun onStop() {
        relay.state.setForeground(false)
        super.onStop()
    }
}

val Healthy = Color(0xFFA4E8BD)
val Attention = Color(0xFFFFD381)
val Muted = Color(0xFFAEB6C2)
private val colors = darkColorScheme(
    primary = Color(0xFF9BBDFF), onPrimary = Color(0xFF092856),
    background = Color(0xFF101113), onBackground = Color(0xFFE8EAF0),
    surface = Color(0xFF191B20), onSurface = Color(0xFFE8EAF0),
    onSurfaceVariant = Muted, outline = Color(0xFF788291), outlineVariant = Color(0xFF30343B),
    error = Color(0xFFFFA5A5),
)

@Composable
fun RelayTheme(content: @Composable () -> Unit) {
    MaterialTheme(colorScheme = colors) {
        Surface(Modifier.fillMaxSize(), color = colors.background) {
            Column(Modifier.safeDrawingPadding().imePadding()) { content() }
        }
    }
}

private val localTime = DateTimeFormatter.ofPattern("HH:mm:ss").withZone(ZoneId.systemDefault())
fun clock(timestamp: String) = runCatching { localTime.format(Instant.parse(timestamp)) }.getOrDefault("—")

@Composable
fun Header(title: String, back: (() -> Unit)? = null, action: @Composable () -> Unit = {}) {
    Row(Modifier.fillMaxWidth().heightIn(min = 64.dp), verticalAlignment = Alignment.CenterVertically) {
        if (back != null) TextButton(onClick = back) { Text("Back") }
        Text(title, Modifier.weight(1f).semantics { heading() }, style = MaterialTheme.typography.titleLarge,
            fontWeight = FontWeight.SemiBold, maxLines = 2, overflow = TextOverflow.Ellipsis)
        action()
    }
    HorizontalDivider()
}

@Composable
fun Caption(text: String, modifier: Modifier = Modifier, color: Color = Muted) {
    Text(text, modifier, color = color, style = MaterialTheme.typography.bodyMedium)
}

@Composable
fun Status(state: RunState) {
    val color = when (state) {
        RunState.running, RunState.succeeded -> Healthy
        RunState.queued, RunState.starting, RunState.cancel_requested -> Attention
        RunState.failed, RunState.interrupted -> MaterialTheme.colorScheme.error
        RunState.cancelled -> Muted
    }
    Surface(shape = RoundedCornerShape(24.dp), color = color.copy(alpha = 0.1f),
        border = BorderStroke(1.dp, color.copy(alpha = 0.18f))) {
        Row(Modifier.padding(horizontal = 10.dp, vertical = 4.dp), verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(6.dp)) {
            Spacer(Modifier.size(8.dp).background(color, CircleShape))
            Text(state.label, color = color, style = MaterialTheme.typography.labelLarge)
        }
    }
}

@Composable
fun Connection(message: String, online: Boolean, refresh: () -> Unit) {
    Row(verticalAlignment = Alignment.CenterVertically) {
        Caption(message, Modifier.weight(1f), if (online) Healthy else Attention)
        TextButton(onClick = refresh) { Text(if (online) "Refresh" else "Retry") }
    }
}

@Composable
private fun Relay(vm: RelayState) {
    val canBack = vm.screen != Screen.Agents && vm.origin != null
    BackHandler(enabled = canBack || vm.busy) { vm.back() }
    val agentsScroll = rememberLazyListState()
    // Preserve scroll through detail, rotation and pagination, but start a new snapshot at the top.
    val historyScroll = key(vm.history.loadedAt) { rememberLazyListState() }
    Column(Modifier.fillMaxSize()) {
        Column(Modifier.fillMaxWidth().weight(1f).padding(horizontal = 16.dp)) {
            when (vm.screen) {
                Screen.Loading -> CircularProgressIndicator()
                Screen.Settings -> Settings(vm.origin, vm.busy, vm.error, vm::connect, vm::forget, vm::back)
                Screen.Agents -> AgentList(vm.dashboard, vm.origin.orEmpty(), vm.online, vm.connection,
                    vm::refresh, vm::settings, vm::newAgent, vm::open, agentsScroll)
                Screen.Projects -> ProjectList(vm.dashboard, vm.origin.orEmpty(), vm.online, vm.connection,
                    vm::refresh, vm.canPreselect, vm::newFromProject, vm::newAgent, { vm.selectTab(Screen.Host) })
                Screen.History -> HistoryList(vm.dashboard, vm.history, historyScroll, vm.online, vm.connection,
                    vm::refresh, vm::filterHistory, vm::searchHistory, vm::moreHistory, vm::openCurrentAgent)
                Screen.Host -> HostPanel(vm.origin.orEmpty(), vm.dashboard.health, vm.metrics, vm.online,
                    vm.connection, vm::refresh, vm::settings)
                Screen.NewAgent -> NewAgent(vm.dashboard, vm.origin.orEmpty(), vm.online, vm.connection,
                    vm.draft, vm.busy, vm.retryLaunch, vm.error, { vm.draft = it }, vm::launch, vm::refresh, vm::back)
                Screen.Detail -> {
                    val timeline = vm.timeline
                    if (timeline == null) {
                        Header("Current agent", vm::back)
                        Connection(vm.connection, vm.online, vm::refresh)
                    } else Detail(timeline, vm.dashboard, vm.online, vm.connection, vm.reply, vm.busy, vm.retryReply,
                        vm.error, { vm.reply = it }, vm::followUp, vm::stop, vm::refresh, vm::back,
                        vm::openReview, vm::openPublication, vm.fromHistory, vm.station?.ui, vm::answerStation)
                }
                Screen.Review -> Review(vm.review, vm.dashboard.project(REVIEW_PROJECT), vm.online, vm.connection,
                    vm.busy, vm::editMessage, vm::loadMore, vm::decide, vm::refresh, vm::back)
                Screen.Publication -> Publication(vm.publication, vm.online, vm.connection, vm.busy,
                    vm::editPublication, vm::previewPublication, vm::confirmPublication, vm::refresh, vm::back)
            }
        }
        if (vm.screen.isTab) DashboardNavigation(vm.screen, vm::selectTab)
    }
}
