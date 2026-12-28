package dev.relay.app

import android.app.Application
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.lifecycle.AndroidViewModel
import androidx.lifecycle.viewModelScope
import java.time.Instant
import kotlin.random.Random
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.delay
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext

enum class Screen { Loading, Settings, Agents, NewAgent, Detail, Review, Publication }

data class Dashboard(
    val agents: List<Agent> = emptyList(),
    val refreshed: Instant? = null,
    val health: Health? = null,
    val projects: List<Project> = emptyList(),
    val models: List<Model> = emptyList(),
) {
    val availableProjects = projects.filter {
        when (it.id) {
            REVIEW_PROJECT -> health?.reviewFixture == true
            PUBLICATION_PROJECT -> health?.publicationFixture == true
            else -> true
        }
    }
    fun project(id: String) = availableProjects.find { it.id == id }?.name ?: id
    fun model(id: String) = models.find { it.id == id }?.name ?: id
    fun accepts(draft: Launch) = draft.prompt.validPrompt() &&
        availableProjects.any { it.accepts(draft) } && models.any { it.id == draft.modelId }
}

class RelayViewModel(application: Application) : AndroidViewModel(application) {
    private val store = CredentialStore(application)
    private var api: RelayApi? = null
    private var monitor: Job? = null
    private var pageRead: Job? = null
    private var foreground = false
    private var launchAttempt by mutableStateOf<Submission<Launch>?>(null)
    private var replyAttempt by mutableStateOf<Submission<FollowUp>?>(null)

    var screen by mutableStateOf(Screen.Loading)
        private set
    var dashboard by mutableStateOf(Dashboard())
        private set
    var timeline by mutableStateOf<Timeline?>(null)
        private set
    internal var review by mutableStateOf(ReviewState())
        private set
    internal var publication by mutableStateOf(PublicationState())
        private set
    var online by mutableStateOf(false)
        private set
    var connection by mutableStateOf("")
        private set
    var busy by mutableStateOf(false)
        private set
    var error by mutableStateOf<String?>(null)
        private set
    var draft by mutableStateOf(Launch("", "", ""))
    var reply by mutableStateOf("")
    val origin get() = api?.origin
    val retryLaunch get() = launchAttempt?.body == draft
    val retryReply get() = replyAttempt?.body?.prompt == reply

    init {
        viewModelScope.launch {
            try {
                api = withContext(Dispatchers.IO) { store.load()?.let { deviceApi(application, it) } }
                navigate(if (api == null) Screen.Settings else Screen.Agents)
            } catch (e: CancellationException) {
                throw e
            } catch (_: Exception) {
                navigate(Screen.Settings)
                error = "Cannot open saved credentials. Forget the connection and set it up again."
            }
        }
    }

    fun setForeground(started: Boolean) {
        foreground = started
        reconnect()
    }

    private fun navigate(next: Screen) {
        screen = next
        error = null
        review = ReviewState()
        publication = PublicationState()
        if (next != Screen.Detail) {
            timeline = null
            reply = ""
            replyAttempt = null
        }
        refresh()
    }

    fun back() {
        if (busy || api == null) return
        if (screen == Screen.Review || screen == Screen.Publication) {
            cancelPageRead()
            screen = Screen.Detail // Keep this agent's stream, cursor and follow-up draft.
        } else navigate(Screen.Agents)
    }

    fun settings() = navigate(Screen.Settings)
    fun newAgent() = navigate(Screen.NewAgent)

    fun open(agent: Agent) {
        timeline = Timeline(agent)
        navigate(Screen.Detail)
    }

    fun refresh() {
        if (screen == Screen.Publication) {
            if (busy) return
            // Automatic reconnects check status but cannot dismiss a conflict for the user.
            publication = publication.copy(stale = null)
        }
        if (screen == Screen.Review) {
            if (busy) return
            if (review.stale != null) review = ReviewState()
        }
        reconnect()
    }

    // Detail and both review screens share a monitor. Commands survive rotation.
    private fun reconnect() {
        monitor?.cancel()
        cancelPageRead()
        online = false
        connection = "Connecting…"
        val client = api ?: return
        if (!foreground) return
        monitor = viewModelScope.launch {
            when (screen) {
                Screen.Detail, Screen.Review, Screen.Publication -> watch(client, checkNotNull(timeline).agent.id)
                Screen.Agents, Screen.NewAgent -> poll(client)
                else -> Unit
            }
        }
    }

    private suspend fun poll(client: RelayApi) {
        var loadCatalog = screen == Screen.NewAgent || dashboard.health == null
        while (true) {
            try {
                val health = client.health()
                if (health != dashboard.health) loadCatalog = true
                val projects = if (loadCatalog) client.projects() else dashboard.projects
                val models = if (loadCatalog) client.models() else dashboard.models
                val agents = client.agents()
                dashboard = Dashboard(agents, Instant.now(), health, projects, models)
                loadCatalog = false
                connection = "Online"
                online = true
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                currentCoroutineContext().ensureActive()
                online = false
                connection = e.userMessage()
                if (e is HttpFailure && e.authentication) return
            }
            delay(15_000)
        }
    }

    private suspend fun watch(client: RelayApi, id: String) {
        var backoff = 1_000L
        while (true) {
            try {
                connection = "Replaying events…"
                val snapshot = client.agent(id)
                if (snapshot.projectId == REVIEW_PROJECT || snapshot.projectId == PUBLICATION_PROJECT) {
                    dashboard = dashboard.copy(health = client.health())
                }
                updateTimeline(checkNotNull(timeline).snapshot(snapshot))
                while (!checkNotNull(timeline).caughtUp) {
                    val cursor = checkNotNull(timeline).cursor
                    val page = client.events(id, cursor)
                    val next = page.events.fold(checkNotNull(timeline), Timeline::apply)
                    if (next.cursor == cursor) throw SequenceGap()
                    updateTimeline(next)
                }
                connection = "Connecting stream…"
                client.stream(id, checkNotNull(timeline).cursor).collect { event ->
                    currentCoroutineContext().ensureActive()
                    if (event == null) {
                        online = true
                        connection = "Live"
                        if (screen == Screen.Review) loadChanges()
                        if (screen == Screen.Publication && !busy) loadPublication()
                    } else {
                        updateTimeline(checkNotNull(timeline).apply(event))
                        backoff = 1_000L
                    }
                }
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                currentCoroutineContext().ensureActive()
                cancelPageRead()
                online = false
                connection = if (e is SequenceGap) "Missing events." else e.userMessage()
                if (e is HttpFailure && e.authentication) return
                connection += " Reconnecting…"
                delay(backoff + Random.nextLong(backoff / 2))
                backoff = (backoff * 2).coerceAtMost(30_000L)
            }
        }
    }

    private fun updateTimeline(next: Timeline) {
        val before = checkNotNull(timeline).agent
        timeline = next
        val agent = next.agent
        if (before.runId != agent.runId || before.state != agent.state || before.projectId != agent.projectId ||
            before.executionProfileId != agent.executionProfileId || before.environmentId != agent.environmentId ||
            before.modelId != agent.modelId
        ) {
            if (screen == Screen.Publication) {
                cancelPageRead()
                publication = PublicationState(stale = STALE_PUBLICATION)
            } else publication = PublicationState()
            if (screen != Screen.Review) review = ReviewState()
            else if (review.loading || review.changes != null) {
                cancelPageRead()
                review = ReviewState(stale = STALE_REVIEW)
            }
        }
    }

    fun openReview() {
        if (screen != Screen.Detail || !online || busy || timeline?.canReview(dashboard.health) != true) return
        screen = Screen.Review
        loadChanges()
    }

    private fun cancelPageRead() {
        pageRead?.cancel()
        pageRead = null
        if (review.loading) review = review.copy(loading = false)
        publication = publication.invalidate()
    }

    fun loadMore() = loadChanges(more = true)

    private fun loadChanges(more: Boolean = false) {
        val history = timeline ?: return
        if (screen != Screen.Review || !online || busy || review.loading || review.stale != null) return
        if (!history.canReview(dashboard.health)) {
            review = ReviewState(stale = "Review unavailable. Return to the agent to check the current run.")
            return
        }
        val current = review.changes
        val offset = if (more) current?.nextOffset ?: return else 0
        val revision = if (more) current?.revision else null
        review = review.copy(loading = true)
        pageRead = viewModelScope.launch {
            try {
                val page = checkNotNull(api).changes(history.agent.id, offset, revision)
                ensureActive()
                review = review.merge(history.agent, page)
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                ensureActive() // A late HTTP error must not affect the new screen or run.
                reviewFailure(e)
            }
        }
    }

    private fun reviewFailure(error: Exception) {
        if (error is HttpFailure && error.status == 409) {
            review = review.conflict(error.code)
        } else {
            // Don't let an open stream mask denied access or an ambiguous POST. Retry
            // reauthenticates and checks for a receipt; it never repeats the decision.
            monitor?.cancel()
            online = false
            connection = error.userMessage()
            review = review.copy(loading = false)
        }
    }

    fun editMessage(value: String) {
        if (screen == Screen.Review && !busy && review.editable(online)) review = review.copy(message = value)
    }

    internal fun decide(confirmed: ReviewState, decision: Decision) = command {
        if (screen != Screen.Review || timeline?.canReview(dashboard.health) != true) return@command
        val attempt = review.submission(confirmed, decision, online) ?: return@command
        val changes = checkNotNull(confirmed.changes)
        review = confirmed.copy(attempt = attempt)
        try {
            val receipt = checkNotNull(api).review(changes.agentId, attempt)
            // A new run can overtake either a receipt or an error on the live stream.
            if (review.attempt === attempt) review = ReviewState(changes.copy(review = receipt), receipt.commitMessage)
        } catch (e: CancellationException) {
            throw e
        } catch (e: Exception) {
            if (review.attempt === attempt) reviewFailure(e)
        }
    }

    fun openPublication() {
        if (screen != Screen.Detail || !online || busy || timeline?.canPublish(dashboard.health) != true) return
        screen = Screen.Publication
        loadPublication()
    }

    internal fun editPublication(value: String) {
        if (screen == Screen.Publication && publication.ready(online && !busy)) {
            publication = publication.copy(message = value, preview = null)
        }
    }

    internal fun previewPublication(action: PublishAction) {
        val request = publication.request(action, online && !busy) ?: return
        loadPublication(request)
    }

    // Only explicit taps supply a preview request. Replay, reconnect and reconciliation are GET-only.
    private fun loadPublication(request: PublicationRequest? = null) {
        val history = timeline ?: return
        if (screen != Screen.Publication || !online || publication.loading) return
        if (!history.canPublish(dashboard.health)) {
            publication = PublicationState(stale = "Local Git unavailable. Return to the agent to check the current run.")
            return
        }
        val client = checkNotNull(api)
        val id = history.agent.id
        publication = publication.copy(loading = true)
        pageRead = viewModelScope.launch {
            try {
                if (request == null) {
                    val status = client.publication(id)
                    ensureActive()
                    publication = publication.checked(history.agent, status)
                } else {
                    val preview = client.previewPublication(id, request)
                    ensureActive()
                    publication = publication.reviewed(request, preview)
                }
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                ensureActive()
                publicationFailure(e)
            }
        }
    }

    private fun publicationFailure(error: Exception) {
        if (error is HttpFailure && error.status in setOf(400, 409, 503)) {
            publication = publication.conflict(error.code)
        } else {
            monitor?.cancel()
            online = false
            connection = error.userMessage()
            publication = publication.invalidate()
        }
    }

    internal fun confirmPublication(confirmed: PublicationState) = command {
        if (screen != Screen.Publication || timeline?.canPublish(dashboard.health) != true) return@command
        val attempt = publication.submission(confirmed, online) ?: return@command
        val view = checkNotNull(confirmed.preview)
        publication = confirmed.invalidate().copy(attempt = attempt, receipt = null)
        try {
            val receipt = checkNotNull(api).confirmPublication(view.agentId, attempt)
            if (publication.attempt !== attempt) return@command // New run overtook the POST.
            publication = publication.recorded(view, receipt)
        } catch (e: CancellationException) {
            throw e
        } catch (e: Exception) {
            if (publication.attempt !== attempt) return@command
            if (e is HttpFailure && (e.authentication || e.status == 400 || e.status == 409)) {
                publicationFailure(e)
                return@command
            }
            // Ambiguous: retain the key until status identifies this receipt or the user decides again.
        }
        loadPublication() // If disconnected, watch will do this on the next live connection.
    }

    private fun command(block: suspend () -> Unit) {
        if (busy) return
        busy = true
        error = null
        viewModelScope.launch {
            try {
                block()
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                error = e.userMessage()
                if (screen != Screen.Settings) refresh()
            } finally {
                busy = false
            }
        }
    }

    fun connect(origin: String, token: String) = command {
        val credentials = Credentials(requireNotNull(parseOrigin(origin)), token)
        val candidate = deviceApi(getApplication(), credentials)
        candidate.health() // Authenticate before replacing the known connection.
        try {
            withContext(Dispatchers.IO) { store.save(credentials) }
        } catch (e: CancellationException) {
            throw e
        } catch (_: Exception) {
            error = "Android could not securely store the connection."
            return@command
        }
        reset(candidate)
    }

    fun forget() = command {
        withContext(Dispatchers.IO) { store.clear() }
        reset(null)
    }

    private fun reset(next: RelayApi?) {
        api = next
        dashboard = Dashboard()
        draft = Launch("", "", "")
        launchAttempt = null
        navigate(if (next == null) Screen.Settings else Screen.Agents)
    }

    fun launch() = command {
        if (!online || !dashboard.accepts(draft)) return@command
        val submission = launchAttempt.forRequest(draft)
        launchAttempt = submission
        val agent = checkNotNull(api).launch(submission)
        launchAttempt = null
        draft = Launch("", "", "")
        open(agent)
    }

    fun followUp() = command {
        val current = timeline ?: return@command
        if (screen != Screen.Detail || !online || !current.canFollowUp || !reply.validPrompt()) return@command
        if (current.agent.projectId == PUBLICATION_PROJECT && !current.agent.publicationFixture(dashboard.health)) return@command
        val submission = replyAttempt.forRequest(FollowUp(reply))
        replyAttempt = submission
        val snapshot = checkNotNull(api).followUp(current.agent.id, submission)
        replyAttempt = null
        reply = ""
        // Events may already have overtaken the POST response.
        updateTimeline(checkNotNull(timeline).snapshot(snapshot))
        refresh()
    }

    fun stop(confirmedRun: String) = command {
        val current = timeline ?: return@command
        if (!online || !current.caughtUp || !current.agent.state.canStop || current.agent.runId != confirmedRun) return@command
        val snapshot = checkNotNull(api).cancel(current.agent.id, confirmedRun)
        updateTimeline(checkNotNull(timeline).snapshot(snapshot))
        refresh()
    }
}
