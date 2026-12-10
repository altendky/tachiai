package net.fstab.tachiai.feature.connections

import android.os.Bundle
import android.os.SystemClock
import android.view.ViewGroup
import android.widget.LinearLayout
import android.widget.TextView
import androidx.activity.ComponentActivity
import androidx.activity.OnBackPressedCallback
import androidx.core.view.ViewCompat
import androidx.core.view.WindowInsetsCompat
import net.fstab.tachiai.provider.abema.account.AbemaApprovalBrowserRequest
import net.fstab.tachiai.core.AbemaApprovalLine

// Provider-controlled pages only. Foreground, explicit sign-in behavior stays
// with this Activity; shared runtime ownership also admits bounded probe hosts.
// One per approval slot (#1483), each declared in its slot's process.
open class AbemaApprovalBrowserActivity : ComponentActivity() {
    companion object {
        internal const val INSTANCE_ID = "PROVIDER_INSTANCE_ID"
        internal const val OWNER_PROOF = "OWNER_PROOF"
        internal const val VERIFICATION_URI = "VERIFICATION_URI"
        internal const val DEADLINE = "DEADLINE_ELAPSED_MS"
        internal const val EMAIL_NONCE = "EMAIL_CONNECTION_NONCE"
        internal const val RESET_BROWSER_SESSION = "RESET_BROWSER_SESSION"
        internal const val AUTOMATIC_RETURN = "AUTOMATIC_RETURN"
        internal const val OWN_PROFILE = "OWN_PROFILE"
        internal const val SLOT = "APPROVAL_SLOT"
    }
    private var runtime: AbemaApprovalBrowserRuntime? = null
    private var finished = false

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        setResult(RESULT_CANCELED)
        if (savedInstanceState != null) { finishDirect(); return }
        val request = runCatching { AbemaApprovalBrowserRequest(
            checkNotNull(intent.getStringExtra(INSTANCE_ID)), checkNotNull(intent.getStringExtra(OWNER_PROOF)),
            checkNotNull(intent.getStringExtra(VERIFICATION_URI)), intent.getLongExtra(DEADLINE, -1),
            intent.getStringExtra(EMAIL_NONCE), intent.getBooleanExtra(RESET_BROWSER_SESSION, false),
            if (intent.hasExtra(AUTOMATIC_RETURN)) {
                @Suppress("DEPRECATION") val value = intent.extras?.get(AUTOMATIC_RETURN)
                require(value is Boolean); value
            } else false, intent.getBooleanExtra(OWN_PROFILE, false), intent.getIntExtra(SLOT, 0)) }.getOrNull()
        intent.removeExtra(VERIFICATION_URI)
        if (request == null || !request.current(SystemClock.elapsedRealtime())) { finishDirect(); return }
        net.fstab.tachiai.platform.web.DeveloperAccess.allowScreenCapture(window)
        val column = LinearLayout(this).apply { orientation = LinearLayout.VERTICAL }
        ViewCompat.setOnApplyWindowInsetsListener(column) { host, insets ->
            val bars = insets.getInsets(WindowInsetsCompat.Type.systemBars() or WindowInsetsCompat.Type.displayCutout())
            host.setPadding(bars.left, bars.top, bars.right, bars.bottom); insets
        }
        val status = TextView(this).apply {
            text = approvalText(AbemaApprovalLine.PREPARING); setPadding(16, 16, 16, 16)
        }
        column.addView(net.fstab.tachiai.feature.presentation.nativePageHeading(this, approvalText(AbemaApprovalLine.TITLE),
            if (request.automaticReturn) approvalText(AbemaApprovalLine.CANCEL_AUTOMATIC) else approvalText(AbemaApprovalLine.RETURN)) {
            runtime?.close(!request.automaticReturn)
        })
        column.addView(status)
        onBackPressedDispatcher.addCallback(this, object : OnBackPressedCallback(true) {
            override fun handleOnBackPressed() { runtime?.close(!request.automaticReturn) }
        })
        runtime = AbemaApprovalBrowserRuntime(this, request,
            operationCurrent = { !isFinishing && !isDestroyed }, status = { status.text = it },
            onBrowser = { browser ->
                column.addView(browser, LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, 0, 1f))
                setContentView(column)
            }, completed = { accepted -> if (accepted) setResult(RESULT_OK); finishDirect() })
        runtime!!.start()
    }
    override fun onResume() { super.onResume(); runtime?.resume() }
    override fun onPause() { runtime?.pause(); super.onPause() }
    private fun finishDirect() { if (!finished) { finished = true; super.finish() } }
    override fun finish() { if (finished || runtime == null) finishDirect() else runtime?.close(false) }
    override fun onDestroy() { runtime?.close(false); super.onDestroy() }
}

// Approval slots 1 and 2 (#1483): the same browser in their own processes.
class AbemaApprovalBrowserActivity1 : AbemaApprovalBrowserActivity()
class AbemaApprovalBrowserActivity2 : AbemaApprovalBrowserActivity()
