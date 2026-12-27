package dev.relay.app

import androidx.compose.runtime.mutableStateOf
import androidx.compose.ui.test.assertIsEnabled
import androidx.compose.ui.test.assertIsNotEnabled
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performScrollTo
import androidx.test.ext.junit.runners.AndroidJUnit4
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith

@RunWith(AndroidJUnit4::class)
class ScreensTest {
    @get:Rule val compose = createComposeRule()
    private val dashboard = Dashboard(
        health = Health(1, "mock"), projects = listOf(Project("p", "Test", listOf("scratch"))),
        models = listOf(Model("m", "Fixture")),
    )
    private val now = "2026-01-02T10:00:00Z"
    private val agent = Agent("a", "p", "m", "Fixture task", RunState.running, "r", now, now, 0)

    @Test fun launchRequiresPromptAndConnection() {
        val draft = mutableStateOf(Launch("p", "m", "  "))
        val online = mutableStateOf(true)
        compose.setContent {
            RelayTheme {
                NewAgent(dashboard, "https://example.invalid", online.value, "Test", draft.value,
                    false, false, null, { draft.value = it }, {}, {}, {})
            }
        }
        val launch = compose.onNodeWithText("Launch agent")
        launch.performScrollTo().assertIsNotEnabled()
        compose.runOnIdle { draft.value = draft.value.copy(prompt = "Try fixture") }
        launch.assertIsEnabled()
        compose.runOnIdle { online.value = false }
        launch.assertIsNotEnabled()
    }

    @Test fun stopNeedsConfirmationAndFollowUpWaitsForSettlement() {
        val history = mutableStateOf(Timeline(agent))
        var stopped: String? = null
        compose.setContent {
            RelayTheme {
                Detail(history.value, dashboard, true, "Live", "More", false, false, null,
                    {}, {}, { stopped = it }, {}, {})
            }
        }
        compose.onNodeWithText("Stop").performClick()
        compose.onNodeWithText("Keep running").performClick()
        compose.runOnIdle { assertNull(stopped) }
        compose.onNodeWithText("Stop").performClick()
        compose.onNodeWithText("Request stop").performClick()
        compose.runOnIdle {
            assertEquals("r", stopped)
            history.value = history.value.apply(Event(1, "a", "r", 1, now, "state.changed",
                buildJsonObject { put("state", "succeeded") }))
        }
        compose.onNodeWithText("Stop").assertDoesNotExist()
        compose.onNodeWithText("Send follow-up").assertDoesNotExist()
        compose.runOnIdle {
            history.value = history.value.apply(Event(1, "a", "r", 2, now, "run.settled",
                buildJsonObject { put("state", "succeeded") }))
        }
        compose.onNodeWithText("Send follow-up").assertIsEnabled()
    }
}
