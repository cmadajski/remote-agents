package dev.relay.app

import androidx.compose.foundation.background
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.*
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.unit.dp
import java.text.NumberFormat
import java.time.Instant
import java.time.ZoneId
import java.time.format.DateTimeFormatter
import java.time.format.FormatStyle

@Composable
internal fun HostPanel(
    origin: String, health: Health?, lastSample: HostMetrics?, online: Boolean, connection: String,
    refresh: () -> Unit, settings: () -> Unit,
) {
    // A different tab may have seen a new adapter or a capability downgrade since the sample.
    val sample = lastSample?.takeIf { health?.hasMetrics == true && health.adapter == it.adapter }
    Header("Host") { TextButton(onClick = settings) { Text("Settings") } }
    Column(Modifier.fillMaxSize().verticalScroll(rememberScrollState()).padding(bottom = 16.dp)) {
        Row(Modifier.fillMaxWidth().padding(top = 12.dp), verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(12.dp)) {
            Spacer(Modifier.size(12.dp).background(if (online) Healthy else Attention, CircleShape))
            Text(if (online) "Relay reachable" else "Status unknown", Modifier.weight(1f),
                style = MaterialTheme.typography.titleMedium)
            TextButton(onClick = refresh) { Text(if (online) "Refresh" else "Retry") }
        }
        Text(origin, style = MaterialTheme.typography.bodyMedium, fontFamily = FontFamily.Monospace)
        if (!online) Caption(connection, Modifier.padding(top = 8.dp), Attention)
        if (health != null && !health.hasMetrics) {
            Caption("Host metrics are not offered by this host.", Modifier.padding(top = 12.dp))
        }
        if (sample != null) {
            val sampled = DateTimeFormatter.ofLocalizedDateTime(FormatStyle.MEDIUM).withZone(ZoneId.systemDefault())
                .format(Instant.parse(sample.sampledAt))
            Caption(if (online) "Sampled $sampled" else "Stale sample · $sampled",
                Modifier.padding(top = 8.dp), if (online) Muted else Attention)
            HorizontalDivider(Modifier.padding(vertical = 16.dp))
            Column(verticalArrangement = Arrangement.spacedBy(16.dp)) {
                val cpu = sample.cpuPercent
                Meter("CPU", cpu?.let { "${decimal(it)}%" }, cpu?.div(100))
                Meter("Memory", sample.memory?.display(), sample.memory?.usedFraction)
                Meter("Disk", sample.disk?.display(), sample.disk?.usedFraction)
                Caption("Aggregate CPU use · Memory and disk show used / total.")
            }
        }
        if (health != null) {
            HorizontalDivider(Modifier.padding(top = 16.dp))
            HostRow(DashboardIcons.Terminal, if (online) "Configured adapter" else "Last known adapter", health.label)
            if (sample != null) {
                if (sample.adapter == "pi" || sample.piVersion != null) {
                    HostRow(DashboardIcons.Terminal, "Pi version", sample.piVersion ?: "Unavailable")
                }
                HostRow(DashboardIcons.Layers, "Workers", "${sample.active} active / ${sample.capacity} capacity")
                HostRow(DashboardIcons.Agent, "Queued", sample.queued.toString())
            }
        }
    }
}

@Composable
private fun HostRow(icon: ImageVector, label: String, value: String) {
    Row(Modifier.fillMaxWidth().semantics(mergeDescendants = true) {}.padding(vertical = 16.dp),
        verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(12.dp)) {
        Icon(icon, contentDescription = null, tint = Muted)
        Text(label, Modifier.weight(1f))
        Caption(value, Modifier.weight(1f, fill = false))
    }
    HorizontalDivider()
}

@Composable
private fun Meter(label: String, value: String?, fraction: Double?) {
    val largeText = LocalDensity.current.fontScale > 1.15f
    BoxWithConstraints(Modifier.fillMaxWidth().semantics(mergeDescendants = true) {}) {
        val stacked = largeText || maxWidth < 320.dp
        Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
            Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(12.dp)) {
                Text(label, if (stacked) Modifier.weight(1f) else Modifier.width(76.dp))
                if (!stacked) {
                    if (fraction == null) Spacer(Modifier.weight(1f)) else Bar(fraction, Modifier.weight(1f))
                }
                Text(value ?: "Unavailable", style = MaterialTheme.typography.bodyMedium,
                    color = if (value == null) Muted else MaterialTheme.colorScheme.onBackground)
            }
            if (stacked && fraction != null) Bar(fraction, Modifier.fillMaxWidth())
        }
    }
}

@Composable
private fun Bar(fraction: Double, modifier: Modifier) {
    LinearProgressIndicator(progress = { fraction.toFloat() }, modifier = modifier.height(10.dp),
        trackColor = MaterialTheme.colorScheme.outlineVariant, gapSize = 0.dp, drawStopIndicator = {})
}

private fun decimal(number: Double) = NumberFormat.getNumberInstance().apply {
    maximumFractionDigits = 1
}.format(number)

internal fun ByteUsage.display(): String {
    val units = listOf("B", "KiB", "MiB", "GiB", "TiB", "PiB", "EiB")
    var index = 0
    var scale = 1.0
    while (totalBytes >= scale * 1024 && index < units.lastIndex) {
        scale *= 1024
        index++
    }
    return "${decimal(usedBytes / scale)} / ${decimal(totalBytes / scale)} ${units[index]}"
}
