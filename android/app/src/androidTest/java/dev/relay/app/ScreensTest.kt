package dev.relay.app

import androidx.compose.runtime.mutableStateOf
import androidx.compose.ui.test.assertIsEnabled
import androidx.compose.ui.test.assertIsNotEnabled
import androidx.compose.ui.test.hasScrollToIndexAction
import androidx.compose.ui.test.hasText
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performScrollTo
import androidx.compose.ui.test.performScrollToNode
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

    @Test fun settledDemoRequiresAllPagesAndExplicitConfirmationToApprove() {
        val demo = agent.copy(projectId = REVIEW_PROJECT, state = RunState.succeeded,
            executionProfileId = "demo-write", environmentId = "python-demo")
        val mock = dashboard.copy(health = Health(1, "mock", listOf("review_fixture")))
        val file = FileChange("first.txt", "modified", "100644", "100644", 1, 1, false, false, "-old\n+new")
        val first = ChangePage("a", "r", "a".repeat(64), REVIEW_PROJECT, "python-demo", "demo-write",
            "base", "relay/a", "tip", null, true, "passed", CheckpointStatus("verified", "demo", now),
            emptyList(), "Demo proposal", 2, 2, 2, true, emptyList(), listOf(file), 0, 1, null)
        val second = first.copy(files = listOf(file.copy(path = "second.txt")), offset = 1, nextOffset = null)
        val review = mutableStateOf<ReviewState?>(null)
        var submitted: ReviewRequest? = null
        compose.setContent {
            RelayTheme {
                val state = review.value
                if (state == null) {
                    Detail(Timeline(demo, settledRun = "r"), mock, true, "Live", "More", false, false, null,
                        {}, {}, {}, {}, {}, { review.value = ReviewState().merge(demo, first) })
                } else {
                    Review(state, "Demo", true, "Live", false, {}, { review.value = state.merge(demo, second) },
                        { confirmed, decision -> submitted = confirmed.request(decision, true) }, {}, {})
                }
            }
        }
        compose.onNodeWithText("Review changes").performScrollTo().performClick()
        val list = compose.onNode(hasScrollToIndexAction())
        list.performScrollToNode(hasText("Approve"))
        compose.onNodeWithText("Approve").assertIsNotEnabled()
        list.performScrollToNode(hasText("Load more files", substring = true))
        compose.onNodeWithText("Load more files", substring = true).performScrollTo().performClick()
        list.performScrollToNode(hasText("Approve"))
        compose.onNodeWithText("Approve").performClick()
        compose.onNodeWithText("Cancel").performClick()
        compose.runOnIdle { assertNull(submitted) }
        compose.onNodeWithText("Approve").performClick()
        compose.onNodeWithText("Record decision").performClick()
        compose.runOnIdle { assertEquals(ReviewRequest("r", first.revision, "approve", "Demo proposal"), submitted) }
    }

    @Test fun stopNeedsConfirmationAndFollowUpWaitsForSettlement() {
        val history = mutableStateOf(Timeline(agent))
        var stopped: String? = null
        compose.setContent {
            RelayTheme {
                Detail(history.value, dashboard, true, "Live", "More", false, false, null,
                    {}, {}, { stopped = it }, {}, {}, {})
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
