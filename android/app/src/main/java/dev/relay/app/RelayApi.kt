package dev.relay.app

import java.io.IOException
import java.net.URI
import java.util.UUID
import java.util.concurrent.TimeUnit
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.channels.awaitClose
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.callbackFlow
import kotlinx.coroutines.flow.flowOn
import kotlinx.coroutines.flow.map
import kotlinx.coroutines.withContext
import kotlinx.serialization.encodeToString
import okhttp3.ConnectionSpec
import okhttp3.HttpUrl
import okhttp3.HttpUrl.Companion.toHttpUrlOrNull
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody
import okhttp3.RequestBody.Companion.toRequestBody
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import okio.BufferedSink
import okio.ByteString

private val originPattern = Regex("""https://(?:[a-zA-Z0-9.-]+|\[[a-fA-F0-9:.]+])(?::[0-9]{1,5})?/?""", RegexOption.IGNORE_CASE)
private val idPattern = Regex("[A-Za-z0-9._~-]+")
private val simulatedId = Regex("simulated:[0-9a-f]{40}([0-9a-f]{24})?")

internal val tailnetOrigin = BuildConfig.TAILNET_IP.takeIf { it.isNotEmpty() }?.let { "http://$it:8787" }

// Check the input *before* URL normalization (including dot and backslash handling).
fun parseOrigin(value: String): HttpUrl? {
    if (value.removeSuffix("/") == tailnetOrigin) return value.toHttpUrlOrNull()
    if (!originPattern.matches(value) || runCatching { URI(value).host }.getOrNull() == null) return null
    return value.toHttpUrlOrNull()?.takeIf { it.isHttps }
}

fun validToken(token: String) = token.length in 1..4096 && token.all { it in '!'..'~' }

// Not a data class: the generated toString must never include a credential.
class Credentials(val origin: HttpUrl, val token: String) {
    init {
        require(parseOrigin(origin.toString()) == origin && validToken(token))
    }
}

internal class TailnetUnavailable : IOException()

class HttpFailure(val status: Int, val description: String, val code: String? = null) : IOException() {
    val authentication get() = status == 401 || status == 403
}

fun Exception.userMessage(): String = when {
    this is HttpFailure && authentication -> "Access denied ($status). Check the token and permissions in Settings."
    this is HttpFailure -> "HTTP $status · $description"
    this is TailnetUnavailable -> "Tailscale VPN route unavailable. Connect Tailscale and allow Relay to use it."
    this is IOException -> "Connection lost. Check the host, network and connection settings."
    else -> "Invalid or incompatible Relay v1 response."
}

internal val transport = OkHttpClient.Builder()
    .connectionSpecs(listOf(ConnectionSpec.MODERN_TLS))
    .followRedirects(false)
    .followSslRedirects(false)
    .retryOnConnectionFailure(false)
    .callTimeout(30, TimeUnit.SECONDS)
    .pingInterval(20, TimeUnit.SECONDS)
    .build()

private const val MAX_RESPONSE = 4L * 1024 * 1024
private const val MAX_FRAME = 512 * 1024
private const val MAX_PUBLICATION = 512L * 1024
private val jsonType = "application/json; charset=utf-8".toMediaType()

class RelayApi private constructor(
    private val credentials: Credentials,
    private val client: () -> OkHttpClient,
    private val sockets: () -> WebSocket.Factory,
) {
    // Resolve the device transport on each upgrade too (including the debug VPN route check).
    internal constructor(credentials: Credentials, client: () -> OkHttpClient) : this(credentials, client, client)
    internal constructor(credentials: Credentials, client: OkHttpClient, sockets: WebSocket.Factory = client) :
        this(credentials, { client }, { sockets })

    val origin = credentials.origin.toString().removeSuffix("/")
    private val base = credentials.origin.newBuilder().addPathSegments("api/v1").build()

    private fun route(path: String) = base.newBuilder().addPathSegments(path).build()

    private fun agentRoute(id: String, suffix: String? = null): HttpUrl {
        require(idPattern.matches(id) && id != "." && id != "..")
        val builder = route("agents").newBuilder().addPathSegment(id)
        if (suffix != null) builder.addPathSegment(suffix)
        return builder.build()
    }

    private fun request(url: HttpUrl) = Request.Builder().url(url)
        .header("Authorization", "Bearer ${credentials.token}")
        .header("Accept", "application/json")

    private fun post(url: HttpUrl, body: String, key: UUID) = request(url)
        .header("Idempotency-Key", key.toString()).post(body.toRequestBody(jsonType)).build()

    private suspend inline fun <reified T> execute(
        request: Request, publication: Boolean = false, crossinline validate: (T) -> Unit = {},
    ): T = withContext(Dispatchers.IO) {
        client().newCall(request).execute().use { response ->
            val body = response.body ?: throw IOException()
            val source = body.source()
            val limit = if (publication) MAX_PUBLICATION else MAX_RESPONSE
            if (source.request(limit + 1)) throw IOException()
            val text = if (publication) source.readByteArray().decodeToString(throwOnInvalidSequence = true) else source.readUtf8()
            if (!response.isSuccessful) {
                val problem = runCatching { wire.decodeFromString<Problem>(text) }.getOrNull()
                val message = if (publication) "Local Git fixture request rejected"
                    else problem?.message?.replace(credentials.token, "[redacted]")?.take(240)
                throw HttpFailure(response.code, message ?: "Request rejected", problem?.code)
            }
            wire.decodeFromString<T>(text).also(validate)
        }
    }

    internal suspend inline fun <reified T> dashboardGet(path: String, query: Map<String, String> = emptyMap()): T {
        require((path == "host" && query.isEmpty()) || (path == "history" &&
            query.keys.all { it in setOf("limit", "before", "state", "projectId") }))
        val url = route(path).newBuilder().apply { query.forEach { (k, v) -> addQueryParameter(k, v) } }.build()
        return execute(request(url).build())
    }

    suspend fun health() = execute<Health>(request(route("health")).build()).also {
        require(it.version == 1 && it.adapter in setOf("mock", "pi"))
    }

    suspend fun projects() = execute<Projects>(request(route("projects")).build()).projects
        .mapNotNull { project ->
            if (project.id == INPUT_PROJECT) {
                project.copy(name = "Station · confirmation test").takeIf {
                    it.executionProfileIds == listOf(INPUT_PROFILE) && it.environments.isEmpty()
                }
            } else if (project.id in publicationProjects) {
                val coding = project.id == CODING_PROJECT
                val profile = if (coding) CODING_PROFILE else PUBLICATION_PROFILE
                val env = if (coding) CODING_ENVIRONMENT else PUBLICATION_ENVIRONMENT
                val environment = project.environments.singleOrNull { it.id == env } ?: return@mapNotNull null
                project.copy(name = publicationName(project.id), executionProfileIds = listOf(profile),
                    environments = listOf(environment)).takeIf { profile in project.executionProfileIds }
            } else if (project.id == REVIEW_PROJECT) {
                val profiles = project.executionProfileIds.filter { it in demoProfiles }
                val environments = project.environments.filter { it.id in demoEnvironments }
                project.copy(executionProfileIds = profiles, environments = environments)
                    .takeIf { profiles.isNotEmpty() && environments.isNotEmpty() }
            } else project.copy(executionProfileIds = listOf("scratch"), environments = emptyList())
                .takeIf { "scratch" in project.executionProfileIds }
        }

    suspend fun models() = execute<Models>(request(route("models")).build()).models

    suspend fun agents(): List<Agent> {
        val url = route("agents").newBuilder().addQueryParameter("offset", "0")
            .addQueryParameter("limit", "50").build()
        return execute<Agents>(request(url).build()).agents
    }

    suspend fun agent(id: String) = execute<Agent>(request(agentRoute(id)).build()).also { require(it.id == id) }

    suspend fun launch(submission: Submission<Launch>): Agent {
        require(submission.body.prompt.validPrompt() && submission.body.validScope())
        return execute<Agent>(post(route("agents"), wire.encodeToString(submission.body), submission.key)).also {
            val spec = submission.body
            require(it.projectId == spec.projectId && it.modelId == spec.modelId &&
                it.executionProfileId == spec.executionProfileId && it.environmentId == spec.environmentId)
        }
    }

    suspend fun followUp(id: String, submission: Submission<FollowUp>): Agent {
        require(submission.body.prompt.validPrompt())
        return execute<Agent>(post(agentRoute(id, "messages"), wire.encodeToString(submission.body), submission.key))
            .also { require(it.id == id) }
    }

    suspend fun changes(id: String, offset: Int = 0, revision: String? = null): ChangePage {
        require(offset in 0..49 && (offset == 0 || revision != null))
        val url = agentRoute(id, "changes").newBuilder().addQueryParameter("offset", offset.toString())
        if (revision != null) {
            require(revisionPattern.matches(revision))
            url.addQueryParameter("revision", revision)
        }
        val page = execute<ChangePage>(request(url.build()).build())
        require(page.agentId == id && page.runId.isNotBlank() && page.offset == offset &&
            page.synthetic && page.destination == null && page.projectId == REVIEW_PROJECT &&
            page.environmentId in demoEnvironments && page.executionProfileId in demoProfiles &&
            revisionPattern.matches(page.revision) && (revision == null || page.revision == revision))
        val end = offset + page.files.size
        require(page.branch == "relay/$id" && simulatedId.matches(page.base) && simulatedId.matches(page.tip))
        require(page.totalFiles in end..50 && page.files.size <= 3 && page.excluded.size <= 16 &&
            (page.files.isNotEmpty() || page.totalFiles == 0) && page.nextOffset == end.takeIf { it < page.totalFiles })
        require(page.additions >= 0 && page.deletions >= 0 && page.files.all {
            it.kind in setOf("added", "deleted", "modified") && it.diff.toByteArray().size <= 8192 &&
                it.additions >= 0 && it.deletions >= 0 && it.path.isNotBlank() && (!it.binary || it.diff.isEmpty())
        })
        require(page.tests in setOf("passed", "failed", "not_run") &&
            page.checkpoint.status in setOf("verified", "incomplete", "missing"))
        require(!page.canApprove || (page.executionProfileId == "demo-write" && page.totalFiles > 0 &&
            page.blockers.isEmpty() && page.excluded.isEmpty() && page.tests == "passed" &&
            page.checkpoint.status == "verified" && !page.checkpoint.id.isNullOrBlank() &&
            !page.checkpoint.timestamp.isNullOrBlank() && page.files.none { it.binary || it.truncated || it.diff.isEmpty() }))
        page.review?.let {
            require(it.agentId == id && it.runId == page.runId && it.revision == page.revision &&
                (it.decision != "approve" || page.canApprove) &&
                ReviewRequest(it.runId, it.revision, it.decision, it.commitMessage).valid())
        }
        return page
    }

    suspend fun review(id: String, submission: Submission<ReviewRequest>): ReviewReceipt {
        val body = submission.body
        require(body.valid())
        val receipt = execute<ReviewReceipt>(post(agentRoute(id, "review"), wire.encodeToString(body), submission.key))
        require(receipt.agentId == id && receipt.runId == body.runId && receipt.revision == body.revision &&
            receipt.decision == body.decision && receipt.commitMessage == body.commitMessage)
        return receipt
    }

    private fun publicationRoute(id: String): HttpUrl {
        require(publicationUuid.matches(id))
        return agentRoute(id, "publication")
    }

    // Even HTTP follow-ups such as 503 + Retry-After: 0 must not repeat a POST.
    private fun oneShotPost(url: HttpUrl, json: String, key: UUID? = null): Request {
        val builder = request(url)
        if (key != null) builder.header("Idempotency-Key", key.toString())
        return builder.post(object : RequestBody() {
            private val bytes = json.toByteArray()
            override fun contentType() = jsonType
            override fun contentLength() = bytes.size.toLong()
            override fun isOneShot() = true
            override fun writeTo(sink: BufferedSink) { sink.write(bytes) }
        }).build()
    }

    private fun publicationPost(id: String, operation: String, json: String, key: UUID? = null) =
        oneShotPost(publicationRoute(id).newBuilder().addPathSegment(operation).build(), json, key)

    // A 204 only records the decision. Read input.resolved and run.settled via replay.
    internal suspend fun answerInput(question: StationQuestion, submission: Submission<InputAnswer>) {
        require(question.runId == submission.body.runId &&
            listOf(question.agentId, question.runId, question.requestId).all(inputUuid::matches))
        val url = agentRoute(question.agentId, "inputs").newBuilder().addPathSegment(question.requestId).build()
        val post = oneShotPost(url, wire.encodeToString(submission.body), submission.key)
        withContext(Dispatchers.IO) {
            client().newCall(post).execute().use { response ->
                if (!response.isSuccessful) {
                    val source = response.body?.source()
                    val code = if (source == null || source.request(4097)) null else
                        runCatching { wire.decodeFromString<Problem>(source.readUtf8()).code }.getOrNull()
                    throw HttpFailure(response.code, "Station confirmation rejected", code)
                }
                require(response.code == 204 && response.body?.source()?.request(1) != true)
            }
        }
    }

    suspend fun publication(id: String): PublicationStatus =
        execute(request(publicationRoute(id)).build(), publication = true) { it.validate(id) }

    suspend fun previewPublication(id: String, request: PublicationRequest): PublicationPreview {
        require(request.valid())
        val post = publicationPost(id, "preview", wire.encodeToString(request))
        return execute(post, publication = true) { it.validate(id, request) }
    }

    suspend fun confirmPublication(id: String, submission: Submission<PublicationConfirmation>): PublicationReceipt {
        val body = submission.body
        require(body.valid())
        val post = publicationPost(id, "confirm", wire.encodeToString(body), submission.key)
        return execute(post, publication = true) {
            it.validate(id)
            require(it.runId == body.runId && it.action == body.action && it.revision == body.revision)
        }
    }

    suspend fun cancel(id: String, confirmedRun: String): Agent {
        require(UUID.fromString(confirmedRun).toString().equals(confirmedRun, ignoreCase = true))
        val stop = request(agentRoute(id, "cancel"))
            .header("X-Relay-Run-Id", confirmedRun)
            .post(ByteArray(0).toRequestBody()).build()
        return execute<Agent>(stop).also { require(it.id == id) }
    }

    suspend fun events(id: String, after: Long): EventPage {
        val url = agentRoute(id, "events").newBuilder().addQueryParameter("after", after.toString()).build()
        return execute(request(url).build())
    }

    // OkHttp uses WSS for HTTPS and WS for the pinned HTTP origin. Null means handshake accepted.
    internal fun streamRequest(id: String, after: Long) = request(route("events").newBuilder()
        .addQueryParameter("agentId", id).addQueryParameter("after", after.toString()).build()).build()

    fun stream(id: String, after: Long): Flow<Event?> = callbackFlow<String?> {
        val socket = sockets().newWebSocket(streamRequest(id, after), object : WebSocketListener() {
            override fun onOpen(webSocket: WebSocket, response: Response) {
                trySend(null)
            }

            override fun onMessage(webSocket: WebSocket, text: String) {
                // Overflow is a disconnect, not a dropped event. Resume at the last applied seq.
                if (text.length > MAX_FRAME || !trySend(text).isSuccess) close(IOException())
            }

            override fun onMessage(webSocket: WebSocket, bytes: ByteString) {
                close(IOException())
            }

            override fun onClosing(webSocket: WebSocket, code: Int, reason: String) {
                close(IOException())
            }

            override fun onFailure(webSocket: WebSocket, t: Throwable, response: Response?) {
                close(if (response != null) HttpFailure(response.code, "Stream rejected") else IOException())
            }
        })
        awaitClose { socket.cancel() }
    }.map { raw -> raw?.let { wire.decodeFromString<Event>(it) } }.flowOn(Dispatchers.IO)
}
