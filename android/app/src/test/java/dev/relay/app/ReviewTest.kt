package dev.relay.app

import org.junit.Assert.*
import org.junit.Test

class ReviewTest {
    private val mock = Health(1, "mock", listOf("review_fixture"))
    private val scratch = Project("scratch", "Scratch", listOf("scratch"))
    private val demo = Project(REVIEW_PROJECT, "Review", listOf("demo-write"),
        listOf(Environment("python-demo", "Python")))
    private val dashboard = Dashboard(health = mock, projects = listOf(scratch, demo), models = listOf(Model("m", "Test")))
    private val launch = Launch(demo.id, "m", "Test", "demo-write", "python-demo")
    private val now = "2026-01-02T10:00:00Z"
    private val agent = Agent("a", demo.id, "m", "Test", RunState.succeeded, "r", now, now, 1, "demo-write", "python-demo")
    private val file = FileChange("a.txt", "modified", "100644", "100644", 1, 1, false, false, "-old\n+new\n")
    private val first = ChangePage(
        agent.id, agent.runId, "a".repeat(64), demo.id, "python-demo", "demo-write", "base", "relay/a", "tip",
        null, true, "passed", CheckpointStatus("verified", "id", now), emptyList(), "Proposed", 2, 2, 2,
        true, emptyList(), listOf(file), 0, 1, null,
    )
    private val second = first.copy(files = listOf(file.copy(path = "b.txt")), offset = 1, nextOffset = null)
    private val partial = ReviewState().merge(agent, first)
    private val complete = partial.merge(agent, second)

    @Test fun projectSelectionClearsIncompatibleOptionsAndRequiresAdvertisedBindings() {
        val old = launch.chooseProject("scratch")
        assertEquals(Launch("scratch", "m", "Test"), old)
        assertTrue(dashboard.accepts(old))
        assertFalse(dashboard.accepts(old.chooseProject(demo.id)))
        assertEquals(launch, launch.chooseProject(demo.id))
        assertTrue(dashboard.accepts(launch))
        for (bad in listOf(launch.copy(prompt = " "), launch.copy(modelId = "other"),
            launch.copy(environmentId = "assets-demo"), launch.copy(environmentId = null),
            launch.copy(executionProfileId = "demo-read"), launch.copy(executionProfileId = "scratch"),
            old.copy(environmentId = "python-demo"), old.copy(executionProfileId = "demo-write"))) {
            assertFalse(dashboard.accepts(bad))
        }
        for (health in listOf(null, Health(1, "mock"), mock.copy(adapter = "pi"))) {
            val limited = dashboard.copy(health = health)
            assertEquals(listOf(scratch), limited.availableProjects)
            assertTrue(limited.accepts(old))
            assertFalse(limited.accepts(launch))
        }
    }

    @Test fun reviewRequiresASuccessfulSettledDemoOnAnOptedInMock() {
        val history = Timeline(agent, cursor = 1, settledRun = agent.runId)
        assertTrue(history.canReview(mock))
        assertFalse(history.canReview(Health(1, "mock")))
        assertFalse(history.canReview(mock.copy(adapter = "pi")))
        assertFalse(history.copy(cursor = 0).canReview(mock))
        assertFalse(history.copy(settledRun = "old").canReview(mock))
        assertFalse(history.copy(agent = agent.copy(state = RunState.failed)).canReview(mock))
        assertFalse(history.copy(agent = agent.copy(projectId = "scratch")).canReview(mock))
    }

    @Test fun approvalNeedsAllFilesPermissionAndAValidProposal() {
        assertNull(partial.request(Decision.Approve, true))
        assertNotNull(partial.request(Decision.RequestChanges, true))
        val blocked = ReviewState().merge(agent, first.copy(canApprove = false, blockers = listOf("Failed tests")))
        assertNull(blocked.merge(agent, second.copy(canApprove = false, blockers = listOf("Failed tests")))
            .request(Decision.Approve, true))
        assertEquals(reviewDecisions, Decision.entries.map { it.wire }.toSet())
        for (decision in Decision.entries) {
            assertNull(complete.request(decision, false))
            assertNull(complete.copy(loading = true).request(decision, true))
            assertNull(complete.copy(message = "x".repeat(1025)).request(decision, true))
            assertNull(complete.copy(message = "bad\r").request(decision, true))
            assertNotNull(complete.copy(message = "x".repeat(1024)).request(decision, true))
            assertEquals(decision != Decision.Approve, complete.copy(message = "").request(decision, true) != null)
        }
        assertNull(complete.copy(message = " \n").request(Decision.Approve, true))
        assertEquals(ReviewRequest("r", first.revision, "approve", "Proposed"), complete.request(Decision.Approve, true))
    }

    @Test fun refreshKeepsPagesDraftAndRetryOnlyForTheSameRevisionAndRequest() {
        val draft = complete.copy(message = "Edited")
        val attempt = draft.submission(draft, Decision.Approve, true)!!
        val retry = draft.copy(attempt = attempt, loading = true).merge(agent, first)
        assertEquals(2, retry.changes!!.files.size)
        assertEquals("Edited", retry.message)
        assertNull(retry.submission(draft, Decision.Approve, true)) // no stale confirmation
        assertSame(attempt, retry.submission(retry, Decision.Approve, true))
        assertNotEquals(attempt.key, retry.submission(retry, Decision.Reject, true)!!.key)
        val changed = retry.copy(message = "Changed")
        assertNull(changed.submission(retry, Decision.Approve, true))
        assertNotEquals(attempt.key, changed.submission(changed, Decision.Approve, true)!!.key)
        val replaced = retry.merge(agent, first.copy(revision = "b".repeat(64)))
        assertEquals(1, replaced.changes!!.files.size)
        assertNull(replaced.attempt)
        assertEquals(first.suggestedMessage, replaced.message)
        assertNull(replaced.submission(retry, Decision.Reject, true))
    }

    @Test fun neverMixRunsAgentsBindingsRevisionsOrNonContiguousPages() {
        for (other in listOf(agent.copy(runId = "other"), agent.copy(id = "other"),
            agent.copy(environmentId = "assets-demo"), agent.copy(executionProfileId = "demo-read"))) {
            assertEquals(STALE_REVIEW, partial.merge(other, second).stale)
        }
        assertEquals(STALE_REVIEW, partial.merge(agent, second.copy(revision = "b".repeat(64))).stale)
        for (bad in listOf(second.copy(offset = 3), second.copy(branch = "other"), second.copy(files = listOf(file)),
            first.copy(files = listOf(file.copy(diff = "altered"))))) {
            assertThrows(IllegalArgumentException::class.java) { partial.merge(agent, bad) }
        }
    }

    @Test fun conflictsRequireRefreshAndReceiptsPreventFurtherDecisions() {
        val attempt = partial.submission(partial, Decision.KeepWorking, true)
        val pending = partial.copy(attempt = attempt)
        for (code in listOf("stale_review", "already_reviewed", "key_conflict")) {
            val conflict = pending.conflict(code)
            assertNotNull(conflict.stale)
            assertNull(conflict.attempt)
            assertSame(conflict, conflict.merge(agent, second))
            assertNull(conflict.request(Decision.KeepWorking, true))
        }
        val receipt = ReviewReceipt(agent.id, agent.runId, first.revision, "reject", "", now)
        val recorded = pending.merge(agent, second.copy(review = receipt)).merge(agent, first)
        assertEquals(receipt, recorded.changes!!.review)
        assertNull(recorded.attempt)
        assertFalse(recorded.editable(true))
        for (decision in Decision.entries) assertNull(recorded.request(decision, true))
    }
}
