package net.fstab.tachiai.provider.abema

// When a run's bootstrap page opens (#1816). A page's content security
// policy is fixed when it opens, and a continuous slot's names ABEMA's modern
// channel context only with the account. Such a page therefore opens once the
// account worker has decided between the account and a guest; the bundles
// still prepare beside the account check (#603). Every other page opens as
// soon as its host is ready. A newer or cancelled run never opens an older
// run's page.
internal class AbemaPageOpening(private val awaitsAccount: Boolean) {
    private var run = 0L
    private var decided = false
    private var pending: (() -> Unit)? = null
    private var cancelled = false

    @Synchronized fun begin(run: Long) {
        this.run = run; decided = false; pending = null; cancelled = false
    }

    // The host's resources are ready: `open` runs now, or once the account
    // is decided. Returns whether it waits.
    fun hostReady(run: Long, open: () -> Unit): Boolean {
        synchronized(this) {
            if (cancelled || run != this.run) return false
            if (awaitsAccount && !decided) { pending = open; return true }
        }
        open()
        return false
    }

    // The account worker decided this run's account or guest.
    fun accountDecided(run: Long) {
        val open = synchronized(this) {
            if (cancelled || run != this.run) return
            decided = true
            pending.also { pending = null }
        }
        open?.invoke()
    }

    @Synchronized fun cancel() { cancelled = true; pending = null }
}
