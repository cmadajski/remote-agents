package dev.relay.app

import java.io.File
import java.util.UUID
import java.util.concurrent.TimeUnit
import kotlinx.coroutines.delay
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.json.*
import okhttp3.Protocol
import okhttp3.Response
import okhttp3.ResponseBody.Companion.toResponseBody
import okio.Buffer
import org.junit.Assert.*
import org.junit.Assume.assumeTrue
import org.junit.Test

// Opt-in Linux host check: exercise the real Kotlin client and review state
// against Fastify and local Git without a device or paired credential.
// Only the explicitly opted-in Pi test uses a scripted loopback provider.
class PublicationIntegrationTest {
    @Test(timeout = 60_000) fun clientToLocalGitAndBack() = bridge(null, ::exercise)

    @Test(timeout = 120_000) fun scriptedPiTestsAndRevalidation() {
        val pi = System.getenv("RELAY_CODING_E2E_PI")
        assumeTrue("Set RELAY_CODING_E2E_PI to the absolute Pi 1.9.0 path", !pi.isNullOrBlank())
        require(File(pi!!).isAbsolute)
        bridge(pi, ::coding)
    }

    private fun bridge(pi: String?, check: suspend (RelayApi) -> Unit) {
        val node = System.getenv("RELAY_PUBLICATION_E2E_NODE")
        assumeTrue("Set RELAY_PUBLICATION_E2E_NODE to an absolute Node 24 path", !node.isNullOrBlank())
        require(File(node!!).isAbsolute)
        val server = File("../../server").canonicalFile
        require(File(server, "test/publication-bridge.ts").isFile)
        val process = ProcessBuilder(node, "test/publication-bridge.ts").directory(server).apply {
            environment().clear()
            environment()["PATH"] = "/usr/bin"
            if (pi != null) environment()["RELAY_CODING_E2E_PI"] = pi
            redirectError(ProcessBuilder.Redirect.INHERIT)
        }.start()
        val input = process.inputStream.bufferedReader()
        val output = process.outputStream.bufferedWriter()
        try {
            val token = UUID.randomUUID().toString()
            output.write("$token\n")
            val client = transport.newBuilder().addInterceptor { chain ->
                val request = chain.request()
                val frame = buildJsonObject {
                    put("method", request.method)
                    put("path", request.url.encodedPath + (request.url.encodedQuery?.let { "?$it" } ?: ""))
                    put("auth", request.header("Authorization"))
                    put("key", request.header("Idempotency-Key"))
                    request.body?.let { put("payload", Buffer().apply { it.writeTo(this) }.readUtf8()) }
                }
                output.write("$frame\n")
                output.flush()
                val result = Json.parseToJsonElement(checkNotNull(input.readLine())).jsonObject
                Response.Builder().request(request).protocol(Protocol.HTTP_1_1)
                    .code(result.getValue("status").jsonPrimitive.int).message("test")
                    .body(result.getValue("body").jsonPrimitive.content.toResponseBody()).build()
            }.build()
            val api = RelayApi(Credentials(parseOrigin("https://fixture.example.invalid")!!, token), client)
            runBlocking { check(api) }
        } finally {
            output.close()
            if (!process.waitFor(10, TimeUnit.SECONDS)) process.destroyForcibly()
            input.close()
            assertEquals(0, process.exitValue())
        }
    }

    private suspend fun coding(api: RelayApi) {
        val health = api.health()
        assertTrue(health.allowsPublication(CODING_PROJECT))
        assertFalse(health.publicationFixture || health.reviewFixture)
        val project = api.projects().single { it.id == CODING_PROJECT }
        val launch = Launch("scratch", PUBLICATION_MODEL, "Scripted test").chooseProject(project.id)
        assertTrue(project.accepts(launch))
        val id = api.launch(Submission(launch)).id
        var cursor = 0L
        suspend fun turn(n: Int, outcome: RunState, tests: String): PublicationState {
            if (n > 1) api.followUp(id, Submission(FollowUp("Continue test")))
            repeat(32) {
                val agent = api.agent(id)
                if (agent.state.active) { delay(350); return@repeat }
                assertEquals(outcome, agent.state)
                val events = api.events(id, cursor).events
                assertTrue(events.all { it.runId == agent.runId })
                val history = events.fold(Timeline(agent, cursor), Timeline::apply)
                cursor = history.cursor
                assertTrue(history.canPublish(health))
                val tools = events.filter { it.type == "tool.finished" }.map { it.payload }
                val expected = when (n) {
                    1 -> listOf("project_read", "project_write")
                    4 -> listOf("project_read")
                    else -> listOf("project_read", "project_test")
                }
                assertEquals(expected, tools.map { it.getValue("name").jsonPrimitive.content })
                assertEquals(if (n == 2) "error" else "success", tools.last().getValue("status").jsonPrimitive.content)
                assertFalse(events.toString().contains("answer.py"))
                val status = api.publication(id)
                assertEquals(tests, status.tests)
                return PublicationState().checked(agent, status)
            }
            error("Scripted turn $n did not settle")
        }
        suspend fun preview(state: PublicationState, action: PublishAction): PublicationState {
            val request = checkNotNull(state.request(action, true))
            return state.reviewed(request, api.previewPublication(id, request))
        }
        val initial = turn(1, RunState.succeeded, "not_run")
        assertEquals("src/answer.py", initial.status!!.changes.files.single().path)
        assertNull(initial.request(PublishAction.Commit, true))
        val failed = turn(2, RunState.failed, "failed")
        assertEquals(initial.status.changes, failed.status!!.changes)
        assertTrue(failed.status.actions.isEmpty())
        val passed = turn(3, RunState.succeeded, "passed")
        val plan = preview(passed, PublishAction.Commit)
        val local = api.confirmPublication(id, plan.submission(plan, true)!!)
        assertEquals("local_only", local.status)
        val skipped = turn(4, RunState.succeeded, "not_run")
        assertNull(skipped.request(PublishAction.Push, true))
        val retested = turn(5, RunState.succeeded, "passed")
        val delivery = preview(retested, PublishAction.Push)
        assertEquals(local.localTip, delivery.preview!!.outgoing.single().id)
        assertEquals(initial.status.changes, delivery.preview.outgoing.single().changes)
        val receipt = api.confirmPublication(id, delivery.submission(delivery, true)!!)
        assertEquals("pushed", receipt.status)
        assertEquals(local.localTip, api.publication(id).remoteTip)
        val history = checkNotNull(api.history(health, HistoryFilter(projectId = CODING_PROJECT), null))
        assertEquals(5, history.runs.size)
        assertEquals(retested.status!!.runId, history.runs.first().id)
        assertEquals(failed.status.runId, history.runs.single { it.state == RunState.failed }.id)
        assertTrue(history.runs.all { it.agentId == id })
        val host = checkNotNull(api.host(health))
        assertEquals(0, host.active)
        assertEquals(0, host.queued)
        assertEquals(1, host.capacity)
    }

    private suspend fun exercise(api: RelayApi) {
        val health = api.health()
        assertTrue(health.publicationFixture)
        assertFalse(health.reviewFixture)
        val project = api.projects().single { it.id == PUBLICATION_PROJECT }
        val launch = Launch(project.id, api.models().single().id, "Example", project.executionProfileIds.single(),
            project.environments.single().id)
        assertTrue(project.accepts(launch))
        val id = api.launch(Submission(launch)).id
        suspend fun settled(): Agent {
            repeat(50) {
                val agent = api.agent(id)
                if (!agent.state.active) {
                    val timeline = api.events(id, 0).events.fold(Timeline(agent), Timeline::apply)
                    assertTrue(timeline.canPublish(health))
                    return agent
                }
                delay(50)
            }
            error("Fixture did not settle")
        }
        var agent = settled()
        suspend fun review(action: PublishAction): PublicationState {
            val state = PublicationState().checked(agent, api.publication(id)).copy(message = "Example 🌊\n\nReviewed")
            val request = checkNotNull(state.request(action, true))
            return state.reviewed(request, api.previewPublication(id, request))
        }
        val first = review(PublishAction.Commit)
        assertEquals(3, first.preview!!.changes!!.files.size)
        val commit = first.submission(first, true)!!
        val receipt = api.confirmPublication(id, commit)
        assertEquals("local_only", receipt.status)
        assertEquals(receipt, api.publication(id).lastReceipt)
        val old = review(PublishAction.Push)
        val stale = old.submission(old, true)!!
        api.followUp(id, Submission(FollowUp("Continue")))
        agent = settled()
        try {
            api.confirmPublication(id, stale)
            fail("A follow-up must invalidate the push")
        } catch (e: HttpFailure) {
            assertEquals(409, e.status)
            assertEquals("stale_publication", e.code)
        }
        val second = review(PublishAction.CommitAndPush)
        assertEquals(receipt.localTip, second.preview!!.outgoing.single().id)
        val submission = second.submission(second, true)!!
        val pushed = api.confirmPublication(id, submission)
        assertEquals("pushed", pushed.status)
        assertEquals(pushed, api.confirmPublication(id, submission)) // lost acknowledgement
        val final = api.publication(id)
        assertEquals(pushed, final.lastReceipt)
        assertEquals(pushed.localTip, final.localTip)
        assertEquals(pushed.localTip, final.remoteTip)
        assertTrue(final.changes.files.isEmpty())
        assertEquals(listOf("keep_working"), final.actions)
    }
}
