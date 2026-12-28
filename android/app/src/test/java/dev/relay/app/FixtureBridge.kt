package dev.relay.app

import java.io.BufferedWriter
import java.io.File
import java.io.IOException
import java.util.UUID
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicInteger
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.cancelChildren
import kotlinx.coroutines.delay
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.json.*
import okhttp3.Protocol
import okhttp3.Request
import okhttp3.Response
import okhttp3.ResponseBody.Companion.toResponseBody
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import okio.Buffer
import okio.BufferedSource
import okio.ByteString
import okio.buffer
import okio.source
import org.junit.Assert.assertEquals
import org.junit.Assume.assumeTrue

internal enum class Fixture(val piVariable: String?) {
    Publication(null), Coding("RELAY_CODING_E2E_PI"), Input("RELAY_INPUT_E2E_PI"),
}

internal class FixtureConnection(val observe: (Event) -> Unit = {}) : SavedConnection {
    private val credentials = Credentials(parseOrigin("https://fixture.example.invalid")!!, UUID.randomUUID().toString())
    val streams = AtomicInteger()
    override fun load() = credentials
    override fun save(credentials: Credentials) = error("No credential writes")
    override fun clear() = error("No credential writes")
}

private fun executable(name: String): String {
    val path = System.getenv(name)
    assumeTrue("Set $name to an absolute executable path", !path.isNullOrBlank())
    require(File(path!!).isAbsolute)
    return path
}

private fun response(request: Request, status: Int, body: String = "") = Response.Builder()
    .request(request).protocol(Protocol.HTTP_1_1).code(status).message("test").body(body.toResponseBody()).build()

// One outstanding command, shared by OkHttp worker threads and injected sockets.
// A stream's OPEN command ID is its lifetime identity, never reused on reconnect.
private class FixturePipe(
    private val input: BufferedSource, private val output: BufferedWriter,
    private val scope: CoroutineScope, private val connection: FixtureConnection,
) : WebSocket.Factory {
    private var sequence = 0L

    @Synchronized fun exchange(method: String, request: Request? = null, stream: Long? = null): JsonObject {
        val id = ++sequence
        val frame = buildJsonObject {
            put("id", id)
            put("method", method)
            if (stream != null) put("stream", stream)
            if (request != null) {
                put("path", request.url.encodedPath + (request.url.encodedQuery?.let { "?$it" } ?: ""))
                put("auth", request.header("Authorization"))
                put("key", request.header("Idempotency-Key"))
                put("runId", request.header("X-Relay-Run-Id"))
                request.body?.let {
                    val body = Buffer().apply { it.writeTo(this) }.readUtf8()
                    if (body.isNotEmpty()) put("payload", body)
                }
            }
        }
        output.write("$frame\n")
        output.flush()
        val result = Json.parseToJsonElement(input.readUtf8LineStrict(8L * 1024 * 1024)).jsonObject
        check(result.getValue("id").jsonPrimitive.long == id)
        return result
    }

    override fun newWebSocket(request: Request, listener: WebSocketListener): WebSocket {
        check(request.method == "GET")
        return object : WebSocket {
            private val socket = this
            private val job = scope.launch(Dispatchers.IO) {
                val opened = exchange("OPEN", request)
                val status = opened.getValue("status").jsonPrimitive.int
                if (status != 101) {
                    listener.onFailure(socket, IOException(), response(request, status))
                    return@launch
                }
                val stream = opened.getValue("id").jsonPrimitive.long
                connection.streams.incrementAndGet()
                try {
                    ensureActive()
                    listener.onOpen(socket, response(request, status))
                    while (isActive) {
                        // Fetch only queued injectWS frames, never poll an HTTP timeline.
                        val batch = exchange("DRAIN", stream = stream)
                        if (batch.getValue("status").jsonPrimitive.int != 200) {
                            listener.onFailure(socket, IOException(), null)
                            break
                        }
                        val frames = batch.getValue("body").jsonArray
                        for (frame in frames) {
                            ensureActive()
                            val text = frame.jsonPrimitive.content
                            connection.observe(wire.decodeFromString<Event>(text))
                            listener.onMessage(socket, text)
                        }
                        if (frames.isEmpty()) delay(10)
                    }
                } finally {
                    check(exchange("CLOSE", stream = stream).getValue("status").jsonPrimitive.int == 204)
                    connection.streams.decrementAndGet()
                }
            }
            override fun request() = request
            override fun cancel() = job.cancel()
            override fun close(code: Int, reason: String?): Boolean { cancel(); return true }
            override fun queueSize() = 0L
            override fun send(text: String): Boolean = error("Read-only socket")
            override fun send(bytes: ByteString): Boolean = error("Read-only socket")
        }
    }
}

// One isolated server per test. Relay requests go to Fastify over pipes, not a listener.
internal fun fixtureBridge(
    fixture: Fixture, loseResponse: (Request) -> Boolean = { false }, connection: FixtureConnection = FixtureConnection(),
    rejectFirstPush: Boolean = false, check: suspend (RelayApi) -> Unit,
) {
    require(!rejectFirstPush || fixture == Fixture.Publication)
    val node = executable("RELAY_PUBLICATION_E2E_NODE")
    val pi = fixture.piVariable?.let(::executable)
    val server = File("../../server").canonicalFile
    require(File(server, "test/publication-bridge.ts").isFile)
    val process = ProcessBuilder(node, "test/publication-bridge.ts").directory(server).apply {
        if (rejectFirstPush) command().add("--reject-first-push")
        environment().clear()
        environment()["PATH"] = "/usr/bin"
        if (pi != null) environment()[fixture.piVariable!!] = pi
        redirectError(ProcessBuilder.Redirect.INHERIT)
    }.start()
    val input = process.inputStream.source().buffer()
    val output = process.outputStream.bufferedWriter()
    try {
        val credentials = connection.load()
        output.write("${credentials.token}\n")
        output.flush()
        runBlocking {
            val pipe = FixturePipe(input, output, this, connection)
            val client = transport.newBuilder().addInterceptor { chain ->
                val request = chain.request()
                val result = pipe.exchange(request.method, request)
                val status = result.getValue("status").jsonPrimitive.int
                if (loseResponse(request)) {
                    // Drop only a successful recording, never turn a rejection into apparent I/O loss.
                    val path = request.url.encodedPath
                    assertEquals("POST", request.method)
                    when {
                        fixture == Fixture.Input && "/inputs/" in path -> assertEquals(204, status)
                        fixture == Fixture.Publication && path.endsWith("/publication/confirm") -> assertEquals(200, status)
                        else -> error("Unexpected reply loss")
                    }
                    throw IOException("Simulated lost reply")
                }
                response(request, status, result.getValue("body").jsonPrimitive.content)
            }.build()
            try {
                check(RelayApi(credentials, client, pipe))
            } finally {
                // Finish any surviving stream jobs (including CLOSE) before closing stdin.
                coroutineContext.cancelChildren()
            }
        }
        assertEquals(0, connection.streams.get())
    } finally {
        try {
            output.close()
        } finally {
            if (!process.waitFor(10, TimeUnit.SECONDS)) process.destroyForcibly().waitFor()
            input.close()
        }
    }
    assertEquals(0, process.exitValue())
}
