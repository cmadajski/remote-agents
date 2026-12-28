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
// against Fastify and local Git without a device, socket or paired credential.
class PublicationIntegrationTest {
    @Test(timeout = 60_000) fun clientToLocalGitAndBack() {
        val node = System.getenv("RELAY_PUBLICATION_E2E_NODE")
        assumeTrue("Set RELAY_PUBLICATION_E2E_NODE to an absolute Node 24 path", !node.isNullOrBlank())
        require(File(node!!).isAbsolute)
        val server = File("../../server").canonicalFile
        require(File(server, "test/publication-bridge.ts").isFile)
        val process = ProcessBuilder(node, "test/publication-bridge.ts").directory(server).apply {
            environment().clear()
            environment()["PATH"] = "/usr/bin"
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
            runBlocking { exercise(api) }
        } finally {
            output.close()
            if (!process.waitFor(10, TimeUnit.SECONDS)) process.destroyForcibly()
            input.close()
            assertEquals(0, process.exitValue())
        }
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
