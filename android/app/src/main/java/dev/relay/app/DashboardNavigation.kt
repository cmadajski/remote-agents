package dev.relay.app

import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.material3.*
import androidx.compose.runtime.Composable
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.graphics.StrokeCap
import androidx.compose.ui.graphics.StrokeJoin
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.graphics.vector.addPathNodes
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp

// Small outlined glyphs on a common 24dp grid. NavigationBarItem supplies the label and tab semantics.
internal object DashboardIcons {
    private fun outline(name: String, path: String) = ImageVector.Builder(name, 24.dp, 24.dp, 24f, 24f)
        .addPath(addPathNodes(path), stroke = SolidColor(Color.Black), strokeLineWidth = 1.8f,
            strokeLineCap = StrokeCap.Round, strokeLineJoin = StrokeJoin.Round).build()

    val Agent = outline("Agent", "M12 3V7 M6 7H18Q20 7 20 9V18Q20 20 18 20H6Q4 20 4 18V9Q4 7 6 7Z " +
        "M1.5 12V15 M22.5 12V15 M9 12V14 M15 12V14")
    val Folder = outline("Folder", "M4 5H10L12.5 7.5H20Q22 7.5 22 9.5V18Q22 20 20 20H4Q2 20 2 18V7Q2 5 4 5Z")
    val History = outline("History", "M4 12A8.5 8.5 0 1 1 6.5 18 M1.5 10L4 13L7 10.5 M12.5 7.5V12L16 14")
    val Host = outline("Host", "M4 4H20Q22 4 22 6V16Q22 18 20 18H4Q2 18 2 16V6Q2 4 4 4Z M12 18V21 M8 21H16")
    val Chevron = outline("Next", "M9 6L15 12L9 18")
    val Search = outline("Search", "M17 10A7 7 0 1 1 3 10A7 7 0 1 1 17 10 M15 15L21 21")
    val Terminal = outline("Terminal", "M2 5H22V19H2Z M6 9L9 12L6 15 M12 15H16")
    val Layers = outline("Layers", "M2 8L12 3L22 8L12 13Z M2 13L12 18L22 13 M5 18.5L12 22L19 18.5")
    val Add = outline("Add", "M4 12H20 M12 4V20")
}

private val tabs = listOf(
    Screen.Agents to DashboardIcons.Agent, Screen.Projects to DashboardIcons.Folder,
    Screen.History to DashboardIcons.History, Screen.Host to DashboardIcons.Host,
)

@Composable
internal fun DashboardNavigation(current: Screen, select: (Screen) -> Unit) {
    val accent = MaterialTheme.colorScheme.primary
    HorizontalDivider()
    NavigationBar(containerColor = MaterialTheme.colorScheme.background, tonalElevation = 0.dp,
        windowInsets = WindowInsets(0, 0, 0, 0)) {
        tabs.forEach { (screen, glyph) ->
            val selected = current == screen
            NavigationBarItem(
                selected = selected, onClick = { select(screen) }, icon = { Icon(glyph, contentDescription = null) },
                label = { Text(checkNotNull(screen.tabLabel), fontWeight = if (selected) FontWeight.SemiBold else FontWeight.Normal) },
                colors = NavigationBarItemDefaults.colors(
                    selectedIconColor = accent, selectedTextColor = accent, indicatorColor = accent.copy(alpha = 0.19f),
                    unselectedIconColor = Muted, unselectedTextColor = Muted,
                ),
            )
        }
    }
}
