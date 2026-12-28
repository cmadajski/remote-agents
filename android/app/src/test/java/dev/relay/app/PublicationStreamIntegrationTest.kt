package dev.relay.app

import java.util.UUID
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.delay
import kotlinx.coroutines.withTimeout
import okhttp3.Request
import org.junit.Assert.*
import org.junit.Test

/** Opt-in: drive the Android workflow against one disposable publication mock per test, never Pi. */
class PublicationStreamIntegrationTest {
    private val settlements = CopyOnWriteArrayList<Event>()
    private val connection = FixtureConnection { if (it.type == "run.settled") settlements.add(it) }
    private val requests = CopyOnWriteArrayList<Request>()
    private val recorded = CompletableDeferred<Unit>()
    private val release = CountDownLatch(1)
    private lateinit var state: RelayState

    private fun confirms() = requests.filter { it.url.encodedPath.endsWith("/publication/confirm") }
    private fun reads() = requests.count { it.method == "GET" && it.url.encodedPath.endsWith("/publication") }

    private fun review(
        holdAt: Int? = null, loseReceipts: Boolean, rejectFirstPush: Boolean = false,
        test: suspend (RelayApi, PublicationStatus) -> Unit,
    ) {
        fixtureBridge(Fixture.Publication, connection = connection, rejectFirstPush = rejectFirstPush, loseResponse = { request ->
            requests.add(request)
            val confirm = request.url.encodedPath.endsWith("/publication/confirm")
            if (confirm && confirms().size == holdAt) {
                // Fastify already replied. Hold just this OkHttp response, not the stream or pipe lock.
                recorded.complete(Unit)
                assertTrue(release.await(10, TimeUnit.SECONDS))
            }
            confirm && loseReceipts
        }) { api ->
            withTimeout(45_000) {
                state = RelayState(this, connection) { api }
                try {
                    state.setForeground(true)
                    await { state.screen == Screen.Agents && state.online }
                    val health = checkNotNull(state.dashboard.health)
                    assertTrue(health.publicationFixture)
                    assertFalse(health.inputFixture || health.reviewFixture || health.allowsPublication(CODING_PROJECT))
                    state.newAgent()
                    state.draft = state.draft.chooseProject(PUBLICATION_PROJECT).copy(prompt = "Example greeting")
                    await { state.online && state.dashboard.accepts(state.draft) }
                    state.launch()
                    await { !state.busy && state.online && state.timeline?.canPublish(health) == true }
                    assertNull(state.station)
                    state.openPublication()
                    val initial = status()
                    assertEquals(3, initial.changes.files.size)
                    assertEquals(initial.base, initial.localTip)
                    assertNull(initial.remoteTip)
                    test(api, initial)
                } finally {
                    release.countDown()
                    state.setForeground(false)
                }
            }
        }
    }

    private suspend fun await(done: () -> Boolean) {
        withTimeout(12_000) { while (!done() && state.error == null) delay(5) }
        assertNull(state.error)
    }

    private suspend fun status(): PublicationStatus {
        await { !state.busy && state.publication.ready(state.online) }
        assertEquals(Screen.Publication, state.screen)
        assertNull(state.publication.preview)
        assertNull(state.publication.attempt)
        val status = checkNotNull(state.publication.status)
        assertEquals(status.lastReceipt, state.publication.receipt)
        return status
    }

    private suspend fun preview(action: PublishAction): PublicationState {
        state.previewPublication(action)
        await { state.publication.preview != null }
        assertEquals(action.wire, state.publication.preview!!.action)
        return state.publication
    }

    private suspend fun background() {
        state.setForeground(false)
        assertFalse(state.online)
        assertFalse(state.publication.fresh)
        assertNull(state.publication.preview)
        await { connection.streams.get() == 0 }
    }

    private suspend fun staleTap(old: PublicationState) {
        val before = requests.size
        state.confirmPublication(old)
        await { !state.busy }
        assertEquals(before, requests.size)
    }

    // A second client starts a turn while this app stays on the live review screen.
    private suspend fun advance(api: RelayApi, id: String): Agent {
        val next = api.followUp(id, Submission(FollowUp("Update the greeting again")))
        await { state.timeline?.settledRun == next.runId }
        assertTrue(settlements.any { it.runId == next.runId && it.seq == state.timeline!!.cursor })
        assertEquals(STALE_PUBLICATION, state.publication.stale)
        assertNull(state.publication.preview)
        assertNull(state.publication.receipt)
        return next
    }

    @Test(timeout = 60_000) fun stalePushAndLostReceiptsFromLiveReview() =
        review(holdAt = 2, loseReceipts = true) { api, initial ->
            val message = "Review the first greeting"
            state.editPublication(message)
            val old = preview(PublishAction.Commit)
            background()
            state.setForeground(true)
            assertEquals(initial, status())
            assertEquals(message, state.publication.message)
            val commit = preview(PublishAction.Commit)
            assertEquals(old.preview, commit.preview)
            assertNotSame(old, commit)
            staleTap(old) // Equal revision does not authorize a tap from the previous display.

            val beforeCommit = reads()
            state.confirmPublication(commit) // Drop the receipt while online.
            val local = status()
            assertEquals(beforeCommit + 1, reads())
            assertEquals(1, confirms().size)
            assertEquals(commit.preview!!.revision, local.lastReceipt!!.revision)
            assertEquals(PublishAction.Commit.wire, local.lastReceipt.action)
            assertEquals("local_only", local.status)
            assertNotEquals(local.base, local.localTip)
            assertNull(local.remoteTip)
            assertTrue(local.changes.files.isEmpty())
            val push = preview(PublishAction.Push)
            assertEquals(local.localTip, push.preview!!.outgoing.single().id)

            val next = advance(api, initial.agentId)
            staleTap(push)
            background()
            state.setForeground(true)
            await { state.online && state.publication.fresh }
            assertEquals(STALE_PUBLICATION, state.publication.stale)
            assertFalse(state.publication.ready(true)) // Reconnect cannot clear a conflict.
            state.refresh()
            val changed = status()
            assertEquals(next.runId, changed.runId)
            assertNotEquals(initial.checkpoint, changed.checkpoint)
            assertEquals(local.localTip, changed.localTip)
            assertNull(changed.remoteTip)
            assertNull(changed.lastReceipt)
            assertNull(state.publication.request(PublishAction.Push, true))
            state.editPublication("Review the next greeting")
            val both = preview(PublishAction.CommitAndPush)
            val plan = checkNotNull(both.preview)
            assertEquals(push.preview.destination, plan.destination)
            assertEquals("relay/${initial.agentId}", plan.destination!!.branch)
            assertNull(plan.destination.expectedTip)
            assertEquals(changed.changes, plan.changes)
            val earlier = plan.outgoing.single()
            assertEquals(local.localTip, earlier.id)
            assertEquals(message, earlier.message)
            assertEquals(initial.changes, earlier.changes)
            staleTap(push)

            val beforeDelivery = reads()
            state.confirmPublication(both)
            recorded.await()
            assertTrue(state.busy)
            background()
            release.countDown() // Drop the recorded commit-and-push receipt while offline.
            await { !state.busy }
            assertEquals(beforeDelivery, reads())
            assertNull(state.publication.receipt)
            assertEquals(plan.revision, state.publication.attempt!!.body.revision)
            state.setForeground(true)
            val delivered = status()
            assertEquals(beforeDelivery + 1, reads())
            assertEquals(plan.revision, delivered.lastReceipt!!.revision)
            assertEquals(PublishAction.CommitAndPush.wire, delivered.lastReceipt.action)
            assertEquals(plan.destination, delivered.lastReceipt.destination)
            assertEquals("pushed", delivered.status)
            assertNotEquals(local.localTip, delivered.localTip)
            assertEquals(delivered.localTip, delivered.remoteTip)
            assertTrue(delivered.changes.files.isEmpty())
            assertEquals(listOf("keep_working"), delivered.actions)
            staleTap(both)
            background()

            val agent = "/api/v1/agents/${initial.agentId}"
            val path = "$agent/publication"
            assertEquals(listOf("/api/v1/agents", "$path/preview", "$path/preview", "$path/confirm",
                "$path/preview", "$agent/messages", "$path/preview", "$path/confirm"),
                requests.filter { it.method == "POST" }.map { it.url.encodedPath })
            assertEquals(2, confirms().map { UUID.fromString(it.header("Idempotency-Key")) }.distinct().size)
        }

    @Test(timeout = 60_000) fun rejectedPushRequiresReviewOfRetainedTip() = rejectedPush(loseReceipts = false)

    @Test(timeout = 60_000) fun lostRejectionAndDeliveryRepliesNeverRepeatGitActions() = rejectedPush(loseReceipts = true)

    private fun rejectedPush(loseReceipts: Boolean) =
        review(loseReceipts = loseReceipts, rejectFirstPush = true) { _, initial ->
            val message = "Retain this greeting after rejection"
            state.editPublication(message)
            val first = preview(PublishAction.CommitAndPush)
            val original = checkNotNull(first.preview)
            assertEquals(initial.changes, original.changes)
            assertTrue(original.outgoing.isEmpty())
            assertNull(original.destination!!.expectedTip)
            val before = reads()
            state.confirmPublication(first)
            val local = status()
            assertEquals(before + 1, reads())
            val rejected = checkNotNull(local.lastReceipt)
            assertEquals(PublishAction.CommitAndPush.wire, rejected.action)
            assertEquals(original.revision, rejected.revision)
            assertEquals(original.destination, rejected.destination)
            assertEquals("local_only", rejected.status)
            val retained = rejected.localTip
            assertNotEquals(initial.base, retained)
            assertEquals(retained, local.localTip)
            assertEquals("local_only", local.status)
            assertNull(local.remoteTip)
            assertTrue(local.changes.files.isEmpty())
            assertEquals(setOf("keep_working", "push_existing"), local.actions.toSet())
            assertNull(state.publication.request(PublishAction.Commit, true))
            assertNull(state.publication.request(PublishAction.CommitAndPush, true))
            staleTap(first)

            // Even a push-only preview for this exact tip must be reviewed again after reconnect.
            val abandoned = preview(PublishAction.Push)
            background()
            state.setForeground(true)
            assertEquals(local, status())
            val delivery = preview(PublishAction.Push)
            val plan = checkNotNull(delivery.preview)
            assertEquals(abandoned.preview, plan)
            assertNotEquals(original.revision, plan.revision)
            assertEquals(original.destination, plan.destination)
            assertEquals(original.checkpoint, plan.checkpoint)
            assertEquals(retained, plan.tip)
            assertNull(plan.changes)
            assertEquals("", plan.message)
            val outgoing = plan.outgoing.single()
            assertEquals(retained, outgoing.id)
            assertEquals(initial.base, outgoing.parent)
            assertEquals(message, outgoing.message)
            assertEquals(initial.changes, outgoing.changes)
            staleTap(first)
            staleTap(abandoned)
            assertEquals(1, confirms().size)

            val beforePush = reads()
            state.confirmPublication(delivery)
            val delivered = status()
            assertEquals(beforePush + 1, reads())
            val receipt = checkNotNull(delivered.lastReceipt)
            assertEquals(PublishAction.Push.wire, receipt.action)
            assertEquals(plan.revision, receipt.revision)
            assertEquals(plan.destination, receipt.destination)
            assertEquals("pushed", receipt.status)
            assertEquals("pushed", delivered.status)
            assertEquals(retained, receipt.localTip)
            assertEquals(retained, delivered.localTip)
            assertEquals(retained, delivered.remoteTip)
            assertEquals(listOf("keep_working"), delivered.actions)
            staleTap(delivery)
            val path = "/api/v1/agents/${initial.agentId}/publication"
            assertEquals(listOf("/api/v1/agents", "$path/preview", "$path/confirm", "$path/preview",
                "$path/preview", "$path/confirm"), requests.filter { it.method == "POST" }.map { it.url.encodedPath })
            assertEquals(2, confirms().map { UUID.fromString(it.header("Idempotency-Key")) }.distinct().size)
        }

    @Test(timeout = 60_000) fun newTurnOvertakesRecordedCommitBeforeReceiptArrives() =
        review(holdAt = 1, loseReceipts = false) { api, initial ->
            val commit = preview(PublishAction.Commit)
            val before = reads()
            state.confirmPublication(commit)
            recorded.await()
            val next = advance(api, initial.agentId)
            assertTrue(state.busy)
            assertNull(state.publication.attempt)
            release.countDown() // A valid receipt, but no longer for this run.
            await { !state.busy }
            assertEquals(before, reads())
            assertFalse(state.publication.loading)
            assertEquals(STALE_PUBLICATION, state.publication.stale)
            assertNull(state.publication.receipt)
            state.refresh()
            val current = status()
            assertEquals(next.runId, current.runId)
            assertNull(current.lastReceipt)
            assertNotEquals(initial.base, current.localTip)
            assertNull(current.remoteTip)
            val outgoing = preview(PublishAction.CommitAndPush).preview!!.outgoing.single()
            assertEquals(current.localTip, outgoing.id)
            assertEquals(initial.changes, outgoing.changes)
            staleTap(commit)
            assertEquals(1, confirms().size)
        }
}
