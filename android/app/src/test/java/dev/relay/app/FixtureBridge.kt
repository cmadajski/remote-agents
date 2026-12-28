package dev.relay.app

import java.io.File
import java.io.IOException
import java.util.UUID
import java.util.concurrent.TimeUnit
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.json.*
import okhttp3.Protocol
import okhttp3.Request
import okhttp3.Response
import okhttp3.ResponseBody.Companion.toResponseBody
import okio.Buffer
import org.junit.Assert.assertEquals
import org.junit.Assume.assumeTrue

internal enum class Fixture(val piVariable: String?) {
    Publication(null), Coding("RELAY_CODING_E2E_PI"), Input("RELAY_INPUT_E2E_PI"),
}

private fun executable(name: String): String {
    val path = System.getenv(name)
    assumeTrue("Set $name to an absolute executable path", !path.isNullOrBlank())
    require(File(path!!).isAbsolute)
    return path
}

// One isolated server per test. Relay requests go to Fastify over pipes, not a listener.
internal fun fixtureBridge(
    fixture: Fixture, loseResponse: (Request) -> Boolean = { false }, check: suspend (RelayApi) -> Unit,
) {
    val node = executable("RELAY_PUBLICATION_E2E_NODE")
    val pi = fixture.piVariable?.let(::executable)
    val server = File("../../server").canonicalFile
    require(File(server, "test/publication-bridge.ts").isFile)
    val process = ProcessBuilder(node, "test/publication-bridge.ts").directory(server).apply {
        environment().clear()
        environment()["PATH"] = "/usr/bin"
        if (pi != null) environment()[fixture.piVariable!!] = pi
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
                put("runId", request.header("X-Relay-Run-Id"))
                request.body?.let {
                    val body = Buffer().apply { it.writeTo(this) }.readUtf8()
                    if (body.isNotEmpty()) put("payload", body)
                }
            }
            output.write("$frame\n")
            output.flush()
            val result = Json.parseToJsonElement(checkNotNull(input.readLine())).jsonObject
            val status = result.getValue("status").jsonPrimitive.int
            if (loseResponse(request)) {
                assertEquals(204, status)
                throw IOException("Simulated lost reply")
            }
            Response.Builder().request(request).protocol(Protocol.HTTP_1_1)
                .code(status).message("test")
                .body(result.getValue("body").jsonPrimitive.content.toResponseBody()).build()
        }.build()
        val api = RelayApi(Credentials(parseOrigin("https://fixture.example.invalid")!!, token), client)
        runBlocking { check(api) }
    } finally {
        output.close()
        if (!process.waitFor(10, TimeUnit.SECONDS)) process.destroyForcibly().waitFor()
        input.close()
        assertEquals(0, process.exitValue())
    }
}
