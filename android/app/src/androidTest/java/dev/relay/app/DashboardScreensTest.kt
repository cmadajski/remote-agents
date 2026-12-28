package dev.relay.app

import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.runtime.mutableStateOf
import androidx.compose.ui.test.*
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.test.ext.junit.runners.AndroidJUnit4
import java.time.Instant
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith

@RunWith(AndroidJUnit4::class)
class DashboardScreensTest {
    @get:Rule val compose = createComposeRule()
    private val origin = "https://example.invalid"
    private val time = "2026-01-02T10:11:12Z"
    private val dashboard = Dashboard(
        agents = listOf(Agent("a", "p", "m", "Task", RunState.running, "current", time, time, 0)),
        refreshed = Instant.parse(time), health = Health(1, "mock", listOf("history", "host_metrics")),
        projects = listOf(Project("p", "Test project", listOf("scratch")), Project(REVIEW_PROJECT, "Hidden", listOf("demo-read"))),
    )

    @Test fun nativeTabsExposeTheSelectedDestination() {
        val current = mutableStateOf(Screen.Agents)
        compose.setContent { RelayTheme { DashboardNavigation(current.value) { current.value = it } } }
        compose.onNodeWithText("Agents").assertIsSelected()
        for (label in listOf("Projects", "History", "Host")) {
            compose.onNodeWithText(label).performClick().assertIsSelected()
            compose.onNodeWithText("Agents").assertIsNotSelected()
        }
    }

    @Test fun projectsUseTheOfferedCatalogAndPreselectionCannotReplaceADraft() {
        val untouched = mutableStateOf(false)
        var choice: String? = null
        compose.setContent {
            RelayTheme {
                ProjectList(dashboard, origin, true, "Online", {}, untouched.value, { choice = it }, {}, {})
            }
        }
        compose.onNodeWithText("Hidden").assertDoesNotExist()
        compose.onNodeWithText("1 active agent").assertExists()
        compose.onNodeWithText("Continue draft").assertIsEnabled()
        compose.onNodeWithText("Test project").assertIsNotEnabled()
        compose.runOnIdle { untouched.value = true }
        compose.onNodeWithText("Test project").performClick()
        compose.runOnIdle { assertEquals("p", choice) }
    }

    @Test fun historySearchIsLocalAndTapSelectsTheAgentNotTheRun() {
        val run = HistoryRun("past", "a", "p", "m", "Old prompt", RunState.failed, time, null, time)
        val state = mutableStateOf(HistoryState(runs = listOf(run), loadedAt = Instant.parse(time)))
        var selected: String? = null
        compose.setContent {
            RelayTheme {
                HistoryList(dashboard, state.value, rememberLazyListState(), true, "Online", {}, {},
                    { state.value = state.value.copy(search = it) }, {}, { selected = it })
            }
        }
        compose.onNodeWithContentDescription("Search titles").performClick()
        compose.onNodeWithText("loaded pages only", substring = true).assertExists()
        compose.onNode(hasSetTextAction()).performTextReplacement("missing")
        compose.onNodeWithText("Old prompt").assertDoesNotExist()
        compose.onNodeWithText("Clear").performClick()
        compose.runOnIdle { assertNull(selected) }
        compose.onNode(hasScrollToIndexAction()).performScrollToNode(hasText("Old prompt"))
        compose.onNodeWithText("Old prompt").performClick()
        compose.runOnIdle { assertEquals("a", selected) }
    }

    @Test fun legacyHostCanBeReachableWithoutAnyMetrics() {
        val old = HostMetrics(time, "mock", null, 1, 2, 3, 75.0, null, null)
        compose.setContent { RelayTheme { HostPanel(origin, Health(1, "mock"), old, true, "Online", {}, {}) } }
        compose.onNodeWithText("Relay reachable").assertExists()
        compose.onNodeWithText("Host metrics are not offered by this host.").assertExists()
        compose.onNodeWithText("CPU").assertDoesNotExist()
        compose.onNodeWithText("Workers").assertDoesNotExist()
    }

    @Test fun offlineSampleIsStaleAndMissingMetricsAreNotZeroes() {
        val sample = HostMetrics(time, "mock", null, 1, 2, 3, null, ByteUsage(17179869184L, 4294967296L), null)
        compose.setContent { RelayTheme { HostPanel(origin, dashboard.health, sample, false, "Lost", {}, {}) } }
        compose.onNodeWithText("Stale sample", substring = true).assertExists()
        compose.onNodeWithText("Relay reachable").assertDoesNotExist()
        compose.onNodeWithText("12 / 16 GiB").assertExists()
        compose.onAllNodesWithText("Unavailable").assertCountEquals(2)
        compose.onNodeWithText("1 active / 3 capacity").assertExists()
        compose.onNodeWithText("0%").assertDoesNotExist()
    }
}
