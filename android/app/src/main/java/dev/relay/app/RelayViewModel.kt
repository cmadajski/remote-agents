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
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext

enum class Screen { Loading, Settings, Agents, NewAgent, Detail }

data class Dashboard(
    val agents: List<Agent> = emptyList(),
    val refreshed: Instant? = null,
    val health: Health? = null,
    val projects: List<Project> = emptyList(),
    val models: List<Model> = emptyList(),
) {
    fun project(id: String) = projects.find { it.id == id }?.name ?: id
    fun model(id: String) = models.find { it.id == id }?.name ?: id
    fun accepts(draft: Launch) = draft.prompt.validPrompt() &&
        projects.any { it.id == draft.projectId && "scratch" in it.executionProfileIds } &&
        models.any { it.id == draft.modelId }
}

class RelayViewModel(application: Application) : AndroidViewModel(application) {
    private val store = CredentialStore(application)
    private var api: RelayApi? = null
    private var monitor: Job? = null
    private var foreground = false
    private var launchAttempt by mutableStateOf<Submission<Launch>?>(null)
    private var replyAttempt by mutableStateOf<Submission<FollowUp>?>(null)

    var screen by mutableStateOf(Screen.Loading)
        private set
    var dashboard by mutableStateOf(Dashboard())
        private set
    var timeline by mutableStateOf<Timeline?>(null)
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
        refresh()
    }

    private fun navigate(next: Screen) {
        screen = next
        error = null
        if (next != Screen.Detail) {
            timeline = null
            reply = ""
            replyAttempt = null
        }
        refresh()
    }

    fun back() { if (!busy && api != null) navigate(Screen.Agents) }
    fun settings() = navigate(Screen.Settings)
    fun newAgent() = navigate(Screen.NewAgent)

    fun open(agent: Agent) {
        timeline = Timeline(agent)
        navigate(Screen.Detail)
    }

    // Monitoring follows the visible screen. Commands have their own lifetime through rotation.
    fun refresh() {
        monitor?.cancel()
        online = false
        connection = "Connecting…"
        val client = api ?: return
        if (!foreground) return
        monitor = viewModelScope.launch {
            when (screen) {
                Screen.Detail -> watch(client, checkNotNull(timeline).agent.id)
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
                timeline = checkNotNull(timeline).snapshot(snapshot)
                while (!checkNotNull(timeline).caughtUp) {
                    val cursor = checkNotNull(timeline).cursor
                    val page = client.events(id, cursor)
                    val next = page.events.fold(checkNotNull(timeline), Timeline::apply)
                    if (next.cursor == cursor) throw SequenceGap()
                    timeline = next
                }
                connection = "Connecting stream…"
                client.stream(id, checkNotNull(timeline).cursor).collect { event ->
                    if (event == null) {
                        online = true
                        connection = "Live"
                    } else {
                        timeline = checkNotNull(timeline).apply(event)
                        backoff = 1_000L
                    }
                }
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                online = false
                connection = if (e is SequenceGap) "Missing events." else e.userMessage()
                if (e is HttpFailure && e.authentication) return
                connection += " Reconnecting…"
                delay(backoff + Random.nextLong(backoff / 2))
                backoff = (backoff * 2).coerceAtMost(30_000L)
            }
        }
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
        if (!online || !current.canFollowUp || !reply.validPrompt()) return@command
        val submission = replyAttempt.forRequest(FollowUp(reply))
        replyAttempt = submission
        val snapshot = checkNotNull(api).followUp(current.agent.id, submission)
        replyAttempt = null
        reply = ""
        // Events may already have overtaken the POST response.
        timeline = checkNotNull(timeline).snapshot(snapshot)
        refresh()
    }

    fun stop(confirmedRun: String) = command {
        val current = timeline ?: return@command
        if (!online || !current.caughtUp || !current.agent.state.canStop || current.agent.runId != confirmedRun) return@command
        val snapshot = checkNotNull(api).cancel(current.agent.id, confirmedRun)
        timeline = checkNotNull(timeline).snapshot(snapshot)
        refresh()
    }
}
