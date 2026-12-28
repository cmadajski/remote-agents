package dev.relay.app

import androidx.compose.runtime.mutableStateOf
import androidx.compose.ui.test.assertIsEnabled
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performScrollTo
import androidx.test.ext.junit.runners.AndroidJUnit4
import java.time.Instant
import java.util.UUID
import org.junit.Assert.assertEquals
import org.junit.Assert.assertSame
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith

@RunWith(AndroidJUnit4::class)
class StationPanelTest {
    @get:Rule val compose = createComposeRule()
    private val issued = Instant.now()
    private val agent = Agent(UUID.randomUUID().toString(), INPUT_PROJECT, "mock/fixture", "Station test",
        RunState.running, UUID.randomUUID().toString(), issued.toString(), issued.toString(), 5, INPUT_PROFILE)
    private val question = StationQuestion(agent.id, agent.runId, UUID.randomUUID().toString(), issued, issued.plusSeconds(30))
    private val history = mutableStateOf(Timeline(agent, 5, stationQuestion = question))
    private val health = mutableStateOf(Health(1, "mock", listOf("input_fixture", "replay")))
    private val online = mutableStateOf(true)
    private val ui = mutableStateOf<StationUi>(StationOffer(question, 5, null))
    private val answers = mutableListOf<Pair<StationOffer, InputDecision>>()

    private fun render() {
        compose.setContent {
            RelayTheme {
                Detail(history.value, Dashboard(health = health.value), online.value, "Test", "", false, false, null,
                    {}, {}, {}, {}, {}, {}, station = ui.value, answerStation = { offer, decision -> answers.add(offer to decision) })
            }
        }
    }

    private fun click(text: String) = compose.onNodeWithText(text).performScrollTo().performClick()

    @Test fun dismissAndReconnectNeverChooseADecision() {
        render()
        click("Review station question")
        compose.onNodeWithText("Show the synthetic station name?").assertExists()
        click("Not now")
        compose.onNodeWithText("Approve once").assertDoesNotExist()
        click("Review station question")
        compose.runOnIdle { online.value = false }
        compose.onNodeWithText("Approve once").assertDoesNotExist()
        compose.runOnIdle { online.value = true }
        compose.onNodeWithText("Deny").assertDoesNotExist()
        click("Review station question")
        val refreshed = StationOffer(question.copy(), 5, null)
        compose.runOnIdle { ui.value = refreshed }
        compose.onNodeWithText("Approve once").assertDoesNotExist()
        compose.runOnIdle { assertTrue(answers.isEmpty()) }
        click("Review station question")
        click("Approve once")
        compose.runOnIdle {
            assertSame(refreshed, answers.single().first)
            assertEquals(InputDecision.approve, answers.single().second)
        }
    }

    @Test fun expiryAndChangedScopeRemoveTheDialogAndRetryOnlyOffersTheChosenAnswer() {
        render()
        click("Review station question")
        compose.runOnIdle { ui.value = StationNotice.Expired }
        compose.onNodeWithText("Deny").assertDoesNotExist()
        compose.onNodeWithText(StationNotice.Expired.message).assertExists()
        compose.runOnIdle { ui.value = StationOffer(question, 5, null) }
        click("Review station question")
        compose.runOnIdle { history.value = history.value.copy(agent = agent.copy(runId = UUID.randomUUID().toString())) }
        compose.onNodeWithText("Approve once").assertDoesNotExist()
        compose.runOnIdle {
            history.value = history.value.copy(agent = agent)
            health.value = health.value.copy(adapter = "pi")
        }
        compose.onNodeWithText("Review station question").assertDoesNotExist()
        compose.runOnIdle { health.value = health.value.copy(adapter = "mock") }
        click("Review station question")
        click("Deny")
        compose.runOnIdle {
            assertEquals(InputDecision.deny, answers.single().second)
            ui.value = StationOffer(question, 5, InputDecision.deny)
        }
        click("Review retry")
        compose.onNodeWithText("Retry approval").assertDoesNotExist()
        compose.onNodeWithText("Retry denial").assertIsEnabled()
        click("Retry denial")
        compose.runOnIdle { assertEquals(listOf(InputDecision.deny, InputDecision.deny), answers.map { it.second }) }
    }
}
