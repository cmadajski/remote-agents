package dev.relay.app

import java.io.IOException
import kotlinx.coroutines.runBlocking
import okhttp3.Protocol
import okhttp3.Request
import okhttp3.Response
import okhttp3.ResponseBody.Companion.toResponseBody
import okio.Buffer
import org.junit.Assert.*
import org.junit.Test

class PublicationTest {
    private val id = "11111111-1111-4111-8111-111111111111"
    private val run = "22222222-2222-4222-8222-222222222222"
    private val branch = "relay/$id"
    private val now = "2026-01-02T01:02:03Z"
    private val checkpoint = "0003-${"f".repeat(64)}"
    private val base = "a".repeat(40)
    private val tip = "b".repeat(40)
    private val revision = "c".repeat(64)
    private val destination = PublicationDestination("33333333-3333-4333-8333-333333333333", branch, null)
    private val file = FileChange("a.txt", "modified", "100644", "100644", 1, 1, false, false, "-old\n+new\n")
    private val delta = PublicationDelta(listOf(file), 1, 1, emptyList())
    private val clean = PublicationDelta(emptyList(), 0, 0, emptyList())
    private val old = OutgoingCommit(tip, base, "d".repeat(40), "Earlier", now, delta)
    private val agent = Agent(id, PUBLICATION_PROJECT, PUBLICATION_MODEL, "Test", RunState.succeeded, run, now, now, 1,
        PUBLICATION_PROFILE, PUBLICATION_ENVIRONMENT)
    private val status = PublicationStatus(id, run, PUBLICATION_PROJECT, true, base, branch, tip, null, "local_only",
        checkpoint, now, "not_run", listOf("keep_working", "commit_only", "commit_and_push"), "Suggested", delta, null)
    private val request = PublicationRequest(run, "commit_and_push", "Edited\n🌊")
    private val view = PublicationPreview(id, run, PUBLICATION_PROJECT, true, base, branch, tip, checkpoint, now,
        "not_run", revision, request.action, request.message, destination, listOf(old), delta)
    private val receipt = PublicationReceipt(id, run, PUBLICATION_PROJECT, true, branch, "e".repeat(40), checkpoint,
        revision, request.action, destination, "local_only", now)
    private val state = PublicationState().checked(agent, status).copy(message = request.message)
    private val reviewed = state.reviewed(request, view)
    private val submission = reviewed.submission(reviewed, true)!!
    private val pending = reviewed.invalidate().copy(attempt = submission)
    private val requests = mutableListOf<Request>()

    private fun api(code: Int = 200, respond: (String) -> String) = RelayApi(
        Credentials(parseOrigin("https://fixture.invalid")!!, "test-only"),
        transport.newBuilder().addInterceptor { chain ->
            val sent = chain.request()
            requests += sent
            Response.Builder().request(sent).protocol(Protocol.HTTP_1_1).code(code).message("fixture")
                .body(respond(sent.url.encodedPath).toResponseBody()).build()
        }.build(),
    )

    @Test fun optInScopeAndSettlementAreSeparateFromScratchAndReview() = runBlocking {
        val mock = Health(1, "mock", listOf("publication_fixture"))
        val api = api { """{"projects":[{"id":"publication-demo","name":"Greetings · local Git demo",
            "executionProfileIds":["fixture-edit","scratch"],"environments":[{"id":"local-git","name":"Test"},
            {"id":"python-demo","name":"Other"}]}]}""" }
        val project = api.projects().single()
        assertEquals(listOf("fixture-edit"), project.executionProfileIds)
        assertEquals("local-git", project.environments.single().id)
        val dashboard = Dashboard(health = mock, projects = listOf(project), models = listOf(Model("mock/fixture", "Test")))
        val launch = Launch("scratch", "other", "Test").chooseProject(PUBLICATION_PROJECT)
        assertEquals(Launch("publication-demo", "mock/fixture", "Test", "fixture-edit", "local-git"), launch)
        assertTrue(dashboard.accepts(launch))
        assertEquals(Launch("scratch", "mock/fixture", "Test"), launch.chooseProject("scratch"))
        for (bad in listOf(launch.copy(modelId = "other"), launch.copy(executionProfileId = "scratch"),
            launch.copy(environmentId = null), launch.copy(projectId = REVIEW_PROJECT))) assertFalse(bad.validScope())
        val timeline = Timeline(agent, 1, settledRun = run)
        assertTrue(timeline.canPublish(mock))
        assertFalse(timeline.canReview(mock))
        val mixed = Health(1, "mock", listOf("review_fixture", "publication_fixture"))
        assertFalse(mixed.reviewFixture)
        for (health in listOf(null, Health(1, "mock", listOf("review_fixture")), mixed, mock.copy(adapter = "pi"))) {
            assertFalse(dashboard.copy(health = health).accepts(launch))
            assertFalse(timeline.canPublish(health))
        }
        for (other in listOf(timeline.copy(cursor = 0), timeline.copy(settledRun = id),
            timeline.copy(agent = agent.copy(projectId = REVIEW_PROJECT)), timeline.copy(agent = agent.copy(modelId = "m")),
            timeline.copy(agent = agent.copy(state = RunState.failed)))) assertFalse(other.canPublish(mock))
    }

    @Test fun scopedTestModeCannotBorrowAReceiptOrPublishUntestedWork() {
        val health = Health(1, "mock", listOf("coding_fixture"))
        val scoped = agent.copy(projectId = CODING_PROJECT, executionProfileId = CODING_PROFILE,
            environmentId = CODING_ENVIRONMENT)
        assertTrue(scoped.publicationFixture(health))
        assertFalse(agent.publicationFixture(health))
        assertFalse(scoped.publicationFixture(Health(1, "mock", listOf("publication_fixture"))))
        assertFalse(scoped.publicationFixture(health.copy(adapter = "pi")))
        assertFalse(scoped.publicationFixture(health.copy(capabilities = listOf("publication_fixture", "coding_fixture"))))
        val success = status.copy(projectId = CODING_PROJECT, tests = "passed")
        success.validate(id)
        val untested = success.copy(tests = "not_run")
        assertThrows(IllegalArgumentException::class.java) { untested.validate(id) }
        assertThrows(IllegalArgumentException::class.java) { success.copy(tests = "failed").validate(id) }
        assertThrows(IllegalArgumentException::class.java) {
            view.copy(projectId = CODING_PROJECT).validate(id, request)
        }
        val rejected = success.copy(tests = "failed", actions = emptyList())
        rejected.validate(id)
        val failed = scoped.copy(state = RunState.failed)
        assertNull(PublicationState().checked(failed, rejected).request(PublishAction.Commit, true))
        assertEquals(STALE_PUBLICATION, PublicationState().checked(failed, success).stale)
        assertEquals(STALE_PUBLICATION, PublicationState().checked(scoped, status).stale)
        assertThrows(IllegalArgumentException::class.java) {
            pending.recorded(view, receipt.copy(projectId = CODING_PROJECT))
        }
    }

    @Test fun authenticatedReadsOneShotPreviewAndOnlyConfirmGetsAKey() = runBlocking {
        val path = "/api/v1/agents/$id/publication"
        val api = api {
            when (it) {
                path -> wire.encodeToString(status)
                "$path/preview" -> wire.encodeToString(view)
                "$path/confirm" -> wire.encodeToString(receipt)
                else -> error("Wrong route")
            }
        }
        assertEquals(status, api.publication(id))
        assertEquals(view, api.previewPublication(id, request))
        assertEquals(receipt, api.confirmPublication(id, submission))
        assertEquals(listOf("GET", "POST", "POST"), requests.map { it.method })
        assertTrue(requests.all { it.header("Authorization") == "Bearer test-only" })
        assertEquals(listOf(null, null, submission.key.toString()), requests.map { it.header("Idempotency-Key") })
        assertEquals(listOf(wire.encodeToString(request), wire.encodeToString(submission.body)), requests.drop(1).map {
            val body = it.body!!
            assertTrue(body.isOneShot())
            Buffer().apply { body.writeTo(this) }.readUtf8()
        })
    }

    @Test fun invalidInputsNeverDispatchAndErrorsDoNotEchoDiagnostics() {
        val api = api(409) { """{"code":"stale_publication","message":"private diagnostic"}""" }
        assertTrue(request.copy(message = "🌊".repeat(512)).valid())
        for (bad in listOf(request.copy(message = "🌊".repeat(513)), request.copy(message = " \n"),
            request.copy(message = "x\u202ey"), request.copy(message = "x\t"), request.copy(runId = "bad"),
            request.copy(action = "push_existing"), request.copy(action = "keep_working"), request.copy(action = "approve"))) {
            assertThrows(IllegalArgumentException::class.java) { runBlocking { api.previewPublication(id, bad) } }
        }
        for (rev in listOf(revision.uppercase(), tip, "../")) {
            assertThrows(IllegalArgumentException::class.java) {
                runBlocking { api.confirmPublication(id, Submission(submission.body.copy(revision = rev))) }
            }
        }
        assertThrows(IllegalArgumentException::class.java) { runBlocking { api.publication("bad") } }
        assertTrue(requests.isEmpty())
        val failure = assertThrows(HttpFailure::class.java) { runBlocking { api.confirmPublication(id, submission) } }
        assertEquals("stale_publication", failure.code)
        assertFalse(failure.userMessage().contains("private"))
        assertThrows(IOException::class.java) { runBlocking { api { " ".repeat(512 * 1024) + wire.encodeToString(status) }.publication(id) } }
    }

    @Test fun requireVerifiedBindingConsistentRefsAndCompleteBoundedDeltas() {
        status.copy(base = revision, localTip = revision).validate(id)
        status.copy(status = "pushed", remoteTip = tip).validate(id)
        for (bad in listOf(status.copy(branch = "main"), status.copy(projectId = REVIEW_PROJECT), status.copy(synthetic = false),
            status.copy(base = revision), status.copy(localTip = tip.uppercase()), status.copy(status = "pushed"),
            status.copy(remoteTip = tip), status.copy(status = "remote_unknown", remoteTip = base),
            status.copy(tests = "passed"), status.copy(timestamp = "today"), status.copy(checkpoint = revision),
            status.copy(actions = listOf("approve")), status.copy(lastReceipt = receipt),
            status.copy(lastReceipt = receipt.copy(localTip = tip, branch = "main")),
            status.copy(lastReceipt = receipt.copy(localTip = tip, runId = id)),
            status.copy(lastReceipt = receipt.copy(localTip = tip, checkpoint = "0002-$revision")))) {
            assertThrows(IllegalArgumentException::class.java) { bad.validate(id) }
        }
        for (bad in listOf(file.copy(binary = true), file.copy(truncated = true), file.copy(diff = "🌊".repeat(2049)),
            file.copy(diff = ""), file.copy(path = "../secret"), file.copy(additions = 2), file.copy(oldMode = null))) {
            assertThrows(IllegalArgumentException::class.java) { status.copy(changes = delta.copy(files = listOf(bad))).validate(id) }
        }
        for (bad in listOf(delta.copy(excluded = listOf(Exclusion("x", "ignored"))), delta.copy(files = listOf(file, file)),
            PublicationDelta((1..51).map { file.copy(path = "$it.txt") }, 51, 51, emptyList()))) {
            assertThrows(IllegalArgumentException::class.java) { status.copy(changes = bad).validate(id) }
        }
    }

    @Test fun outgoingHistoryMustConnectTheEntireDestinationToTip() {
        val push = request.copy(action = "push_existing", message = "")
        val existing = view.copy(action = push.action, message = "", changes = null)
        existing.validate(id, push)
        view.copy(destination = destination.copy(expectedTip = tip), outgoing = emptyList()).validate(id, request)
        for (bad in listOf(existing.copy(outgoing = emptyList()), existing.copy(tip = base), existing.copy(changes = delta),
            existing.copy(destination = null), existing.copy(destination = destination.copy(branch = "main")),
            existing.copy(destination = destination.copy(expectedTip = revision)), existing.copy(message = "other"),
            existing.copy(outgoing = listOf(old.copy(parent = tip))), existing.copy(outgoing = listOf(old.copy(tree = revision))),
            existing.copy(outgoing = listOf(old.copy(message = ""))), existing.copy(outgoing = List(33) { old }))) {
            assertThrows(IllegalArgumentException::class.java) { bad.validate(id, push) }
        }
        assertThrows(IllegalArgumentException::class.java) { view.copy(changes = null).validate(id, request) }
        assertThrows(IllegalArgumentException::class.java) {
            runBlocking { api { wire.encodeToString(receipt.copy(revision = "b".repeat(64))) }.confirmPublication(id, submission) }
        }
    }

    @Test fun previewAndDialogAreInvalidatedByChangedInputsOrDisconnect() {
        assertNull(state.request(PublishAction.Commit, false))
        assertNull(state.copy(loading = true).request(PublishAction.Commit, true))
        assertNull(state.copy(message = "").request(PublishAction.Commit, true))
        assertEquals("", state.request(PublishAction.Keep, true)!!.message)
        assertNull(state.request(PublishAction.Push, true))
        assertNull(state.submission(state, true))
        assertNull(reviewed.submission(reviewed, false))
        assertNull(reviewed.submission(reviewed.copy(), true))
        assertNull(reviewed.invalidate().submission(reviewed, true))
        for (changed in listOf(view.copy(checkpoint = "0004-$revision"), view.copy(tip = base),
            view.copy(message = "other"), view.copy(changes = clean), view.copy(destination = destination.copy(expectedTip = tip)))) {
            assertEquals(STALE_PUBLICATION, state.reviewed(request, changed).stale)
        }
        for (code in listOf("stale_publication", "publication_blocked", "key_conflict", "unconfirmed")) {
            val stale = pending.conflict(code)
            assertNotNull(stale.stale)
            assertNull(stale.request(PublishAction.Commit, true))
            assertNull(stale.checked(agent, status).request(PublishAction.Commit, true))
            val refreshed = stale.copy(stale = null).checked(agent, status).copy(message = request.message)
            assertNull(refreshed.submission(reviewed, true))
            val newPreview = refreshed.reviewed(request, view)
            assertNotEquals(submission.key, newPreview.submission(newPreview, true)!!.key)
        }
    }

    @Test fun ambiguousRetryNeedsStatusThenNewPreviewAndReusesOnlyIdenticalSubmission() {
        assertNull(pending.request(PublishAction.CommitAndPush, true))
        val unavailable = pending.conflict("inspection_required")
        assertSame(submission, unavailable.attempt)
        assertNull(unavailable.request(PublishAction.Commit, true))
        val checked = unavailable.copy(stale = null).checked(agent, status)
        assertEquals(request.message, checked.message)
        assertNull(checked.preview)
        val retried = checked.reviewed(request, view)
        assertNull(retried.submission(reviewed, true))
        assertSame(submission, retried.submission(retried, true))
        val newer = checked.reviewed(request, view.copy(revision = "e".repeat(64)))
        assertNotEquals(submission.key, newer.submission(newer, true)!!.key)
        val edited = checked.copy(message = "New").reviewed(request.copy(message = "New"), view.copy(message = "New"))
        assertNotEquals(submission.key, edited.submission(edited, true)!!.key)
        val older = pending.checked(agent, status.copy(lastReceipt = receipt.copy(runId = id)))
        assertSame(submission, older.attempt)
        assertNull(older.receipt)
        assertSame(submission, pending.checked(agent, status.copy(lastReceipt = receipt.copy(revision = "d".repeat(64)))).attempt)
        assertNull(pending.checked(agent.copy(runId = id), status.copy(runId = id)).attempt)
        assertEquals(STALE_PUBLICATION, pending.checked(agent.copy(id = run), status).stale)
    }

    @Test fun receiptDoesNotRestoreFreshnessOrEstablishDelivery() {
        val recorded = pending.recorded(view, receipt)
        assertFalse(recorded.fresh)
        assertNull(recorded.request(PublishAction.Push, true))
        val current = status.copy(localTip = receipt.localTip, changes = clean, actions = listOf("push_existing"), lastReceipt = receipt)
        val recovered = pending.checked(agent, current)
        assertNull(recovered.attempt)
        assertEquals(receipt, recovered.receipt)
        assertNull(recovered.request(PublishAction.CommitAndPush, true))
        assertEquals(PublicationRequest(run, "push_existing", ""), recovered.request(PublishAction.Push, true))
        val unknown = current.copy(status = "remote_unknown", lastReceipt = receipt.copy(status = "pushed"))
        val checked = recorded.checked(agent, unknown)
        assertEquals("remote_unknown", checked.status!!.status)
        assertNull(checked.request(PublishAction.Push, true))
    }
}
