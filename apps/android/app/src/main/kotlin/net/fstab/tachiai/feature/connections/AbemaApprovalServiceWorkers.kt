package net.fstab.tachiai.feature.connections

// Every WebView profile keeps its own ServiceWorkerController (#1467), so the
// approval process's request admission covers each one: the browser's profile
// intercepts with its runtime's checks, every other profile refuses every
// request, and each keeps file/content access off and network blocked until
// its own browser resumes. Android-free so the coverage can be tested; C is a
// profile's controller, compared by identity.
internal class AbemaApprovalServiceWorkers<C : Any>(
    // Every profile's controller, the default one included. A failure throws.
    private val controllers: () -> List<C>,
    // Locks settings down and installs the runtime's interception (admit) or a refusal.
    private val configure: (controller: C, admit: Boolean) -> Unit,
    private val blockNetwork: (controller: C, blocked: Boolean) -> Unit,
) {
    private var installed: List<C> = emptyList()
    private var active: C? = null

    // Before the browser can load anything. A failure throws and the runtime refuses.
    fun install(browser: C) {
        val all = distinct(controllers() + browser)
        installed = all
        active = browser
        for (controller in all) configure(controller, controller === browser)
    }

    // Only the browser's own profile is ever unblocked.
    fun resume() { active?.let { blockNetwork(it, false) } }
    fun pause() { for (controller in installed) blockNetwork(controller, true) }

    // Every profile known now or at install refuses and stays blocked. Every
    // controller is attempted; the first failure is rethrown afterwards.
    fun close() {
        val all = distinct(installed + runCatching(controllers).getOrDefault(emptyList()))
        active = null
        var failure: Throwable? = null
        for (controller in all) {
            try { blockNetwork(controller, true); configure(controller, false) }
            catch (error: Throwable) { if (failure == null) failure = error }
        }
        failure?.let { throw it }
    }

    private fun distinct(values: List<C>): List<C> {
        val kept = ArrayList<C>(values.size)
        for (value in values) if (kept.none { it === value }) kept += value
        return kept
    }

    override fun toString() = "AbemaApprovalServiceWorkers(redacted)"
}
