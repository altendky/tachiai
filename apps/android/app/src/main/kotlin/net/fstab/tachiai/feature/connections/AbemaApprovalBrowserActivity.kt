package net.fstab.tachiai.feature.connections

import android.os.Bundle
import android.os.SystemClock
import android.view.ViewGroup
import android.widget.FrameLayout
import android.widget.LinearLayout
import android.widget.TextView
import androidx.activity.ComponentActivity
import androidx.activity.OnBackPressedCallback
import androidx.core.view.ViewCompat
import androidx.core.view.WindowInsetsCompat
import net.fstab.tachiai.provider.abema.account.AbemaApprovalBrowserRequest
import net.fstab.tachiai.core.AbemaApprovalLine
import net.fstab.tachiai.feature.presentation.ProviderTextTranslation
import net.fstab.tachiai.presentation.ProviderTextSource
import net.fstab.tachiai.presentation.PrototypeService

// Provider-controlled pages only. Foreground, explicit sign-in behavior stays
// with this Activity; shared runtime ownership also admits bounded probe hosts.
// One per approval slot (#1483), each declared in its slot's process. The
// header's Translate checkbox (#1936) draws translations of the page's text
// over it, from pictures of the page taken on the device.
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
    private var translate: SignInTranslateChoice? = null
    private var translation: SignInPageTranslation? = null
    private var resumed = false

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
        // The instance's Source language, which this process reads for itself.
        ProviderTextTranslation.refresh(this)
        val choice = SignInTranslateChoice(this) { applyTranslate() }.also { translate = it }
        val heading = net.fstab.tachiai.feature.presentation.nativePageHeading(this, approvalText(AbemaApprovalLine.TITLE),
            if (request.automaticReturn) approvalText(AbemaApprovalLine.CANCEL_AUTOMATIC) else approvalText(AbemaApprovalLine.RETURN)) {
            closeBrowser(!request.automaticReturn)
        }
        heading.addView(choice.checkbox.view, LinearLayout.LayoutParams(ViewGroup.LayoutParams.WRAP_CONTENT,
            ViewGroup.LayoutParams.WRAP_CONTENT).apply { marginEnd = (8 * resources.displayMetrics.density).toInt() })
        column.addView(heading)
        column.addView(status)
        onBackPressedDispatcher.addCallback(this, object : OnBackPressedCallback(true) {
            override fun handleOnBackPressed() { closeBrowser(!request.automaticReturn) }
        })
        runtime = AbemaApprovalBrowserRuntime(this, request,
            operationCurrent = { !isFinishing && !isDestroyed }, status = { status.text = it },
            onBrowser = { browser ->
                // The chips lie over the page in the same frame.
                val page = FrameLayout(this)
                page.addView(browser, FrameLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT))
                translation = SignInPageTranslation(this, browser, page,
                    ProviderTextSource(PrototypeService.ABEMA, request.instanceId))
                column.addView(page, LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, 0, 1f))
                setContentView(column)
                applyTranslate()
            }, completed = { accepted -> if (accepted) setResult(RESULT_OK); closeTranslation(); finishDirect() },
            pageEvent = { translation?.pageChanged(it) })
        choice.load()
        runtime!!.start()
    }
    // The page is translated while it shows and the checkbox is checked.
    private fun applyTranslate() { translation?.set(resumed && translate?.checked == true) }
    private fun closeTranslation() { translation?.close(); translation = null }
    private fun closeBrowser(returnRequested: Boolean) { closeTranslation(); runtime?.close(returnRequested) }
    override fun onResume() { super.onResume(); runtime?.resume(); resumed = true; applyTranslate() }
    override fun onPause() { resumed = false; applyTranslate(); runtime?.pause(); super.onPause() }
    private fun finishDirect() { if (!finished) { finished = true; super.finish() } }
    override fun finish() { if (finished || runtime == null) finishDirect() else closeBrowser(false) }
    override fun onDestroy() { closeBrowser(false); translate?.close(); super.onDestroy() }
}

// Approval slot 1 (#1483): the same browser in its own process.
class AbemaApprovalBrowserActivity1 : AbemaApprovalBrowserActivity()
