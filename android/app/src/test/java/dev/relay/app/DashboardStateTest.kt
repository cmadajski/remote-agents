package dev.relay.app

import java.time.Instant
import org.junit.Assert.*
import org.junit.Test

class DashboardStateTest {
    private val time = "2026-01-02T01:02:03Z"
    private val now = Instant.parse(time)
    private val newest = HistoryRun("new", "agent", "project", "model", "Follow-up", RunState.failed, time, time, time)
    private val older = newest.copy(id = "old", title = "First task")

    @Test fun pagingRetainsRunsOfOneAgentAndSearchIsLocalToLoadedTitles() {
        val first = HistoryState(search = " FIRST ").merge(HistoryPage(listOf(newest), "12"), null, now)
        assertTrue(first.visibleRuns().isEmpty())
        assertEquals("12", first.nextBefore)
        val all = first.merge(HistoryPage(listOf(older), null), "12", now.plusSeconds(20))
        assertEquals(listOf(newest, older), all.runs)
        assertEquals(listOf(older), all.visibleRuns())
        assertTrue(all.copy(search = "project").visibleRuns().isEmpty())
        assertEquals(all.runs, all.copy(search = "").visibleRuns())
        assertNull(all.nextBefore)
        assertEquals(now, all.loadedAt)
        val refreshed = all.merge(HistoryPage(listOf(newest), "10"), null, now.plusSeconds(60))
        assertEquals(listOf(newest), refreshed.runs)
        assertEquals(" FIRST ", refreshed.search)
        assertEquals("10", refreshed.nextBefore)
    }

    @Test fun changedFiltersInvalidateCursorButKeepLocalQuery() {
        val first = HistoryState(search = "task").merge(HistoryPage(listOf(newest), "12"), null, now)
        assertSame(first, first.filtered(HistoryFilter()))
        val next = first.filtered(HistoryFilter(RunState.failed, "project"))
        assertTrue(next.runs.isEmpty())
        assertEquals("task", next.search)
        assertNull(next.loadedAt)
        assertNull(next.nextBefore)
        assertThrows(IllegalArgumentException::class.java) { next.merge(HistoryPage(listOf(older), null), "12", now) }
        assertThrows(IllegalArgumentException::class.java) { first.merge(HistoryPage(listOf(newest), null), "12", now) }
    }

    @Test fun projectShortcutOnlyReplacesUntouchedSelections() {
        val blank = Launch("", "", "")
        val scratch = blank.chooseProject("scratch")
        assertTrue(scratch.canPreselect(false))
        assertFalse(scratch.canPreselect(true))
        assertFalse(scratch.copy(prompt = "don't lose this").canPreselect(false))
        assertFalse(scratch.copy(modelId = "picked").canPreselect(false))
        val review = scratch.chooseProject(REVIEW_PROJECT)
        assertTrue(review.canPreselect(false))
        assertFalse(review.copy(environmentId = "python-demo").canPreselect(false))
        assertFalse(review.validScope())
        for (id in publicationProjects) {
            val fixed = blank.chooseProject(id)
            assertTrue(fixed.canPreselect(false))
            assertTrue(fixed.validScope())
            assertFalse(fixed.copy(prompt = "pending").canPreselect(true))
        }
    }

    @Test fun onlyExplicitlyOfferedFixturesAppearInTheCatalog() {
        val projects = listOf("scratch", REVIEW_PROJECT, PUBLICATION_PROJECT, CODING_PROJECT)
            .map { Project(it, it, listOf("scratch")) }
        fun ids(adapter: String, vararg capabilities: String) =
            Dashboard(health = Health(1, adapter, capabilities.toList()), projects = projects).availableProjects.map { it.id }
        assertEquals(listOf("scratch"), ids("pi", "review_fixture"))
        assertEquals(listOf("scratch"), ids("mock", "history", "host_metrics"))
        assertEquals(listOf("scratch"), ids("mock", "publication_fixture", "coding_fixture"))
        assertEquals(listOf("scratch", REVIEW_PROJECT), ids("mock", "review_fixture"))
        assertEquals(listOf("scratch", PUBLICATION_PROJECT), ids("mock", "publication_fixture"))
        assertEquals(listOf("scratch", CODING_PROJECT), ids("mock", "coding_fixture"))
    }

    @Test fun pushedScreensReturnToOriginAndTabBackReturnsToAgents() {
        assertEquals(Screen.Detail, Screen.Review.backTo(Screen.History))
        assertEquals(Screen.Detail, Screen.Publication.backTo(Screen.History))
        assertEquals(Screen.History, Screen.Detail.backTo(Screen.History))
        assertEquals(Screen.Host, Screen.Settings.backTo(Screen.Host))
        assertEquals(Screen.Projects, Screen.NewAgent.backTo(Screen.Projects))
        assertEquals(Screen.Agents, Screen.History.backTo(Screen.History))
        assertEquals(listOf(Screen.Agents, Screen.Projects, Screen.History, Screen.Host), Screen.entries.filter { it.isTab })
    }
}
