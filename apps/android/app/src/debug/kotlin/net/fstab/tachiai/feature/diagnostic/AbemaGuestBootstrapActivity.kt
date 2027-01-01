package net.fstab.tachiai.feature.diagnostic

import android.annotation.SuppressLint
import android.content.ActivityNotFoundException
import android.content.Intent
import android.content.pm.ActivityInfo
import android.graphics.Bitmap
import android.graphics.Color
import android.os.Build
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.os.SystemClock
import android.text.InputType
import android.util.Log
import android.view.View
import android.view.WindowManager
import android.view.inputmethod.EditorInfo
import android.widget.*
import androidx.activity.ComponentActivity
import androidx.core.graphics.createBitmap
import androidx.core.graphics.drawable.toDrawable
import androidx.core.net.toUri
import androidx.core.view.ViewCompat
import androidx.core.view.WindowInsetsCompat
import java.util.UUID
import java.util.concurrent.Executors
import java.util.concurrent.atomic.AtomicBoolean
import net.fstab.tachiai.BuildConfig
import net.fstab.tachiai.feature.connections.*
import net.fstab.tachiai.platform.diagnostics.*
import net.fstab.tachiai.platform.network.connectionProfileStore
import net.fstab.tachiai.presentation.*
import net.fstab.tachiai.provider.abema.*
import net.fstab.tachiai.provider.abema.account.OwnedAbemaAccountTransport
import net.fstab.tachiai.core.AbemaOneTimeSignInField
import net.fstab.tachiai.core.DiagnosticKey
import net.fstab.tachiai.core.DiagnosticTag
import net.fstab.tachiai.core.abemaOneTimeSignInFieldValid
import net.fstab.tachiai.platform.diagnostics.logDiagnostic

// Explicit fixed-status diagnostic frontend. Normal refresh uses the same
// coordinator from a bound service and never launches this Activity.
@SuppressLint("SetTextI18n")
class AbemaGuestBootstrapActivity : ComponentActivity() {
    private val handler = Handler(Looper.getMainLooper())
    private val worker = Executors.newSingleThreadExecutor()
    private val foreground = AtomicBoolean()
    private lateinit var runtime: AbemaMetadataRuntimeCoordinator
    private lateinit var status: TextView
    private lateinit var choose: Spinner
    private lateinit var start: Button
    private lateinit var verifyProfile: Button
    private lateinit var verifyEpisode: Button
    private lateinit var verifyChallenge: Button
    private lateinit var observeToken: Button
    private lateinit var signIn: Button
    private lateinit var oneTimeSignIn: Button
    private lateinit var approval: LinearLayout
    private lateinit var page: ScrollView
    // The device sign-in trial (#196), from its button until its report.
    private var trialOwner: AbemaCatalogRouteOwner? = null
    private var trial: AbemaDeviceLinkTrial? = null
    // The ID and one-time password trial (#2040), from its sign-in until its report.
    private var oneTimeTrial: AbemaOneTimePasswordTrial? = null
    private var instances: List<ProviderInstance> = emptyList()
    private var nonce: String? = null

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        if (!BuildConfig.DEBUG || Build.VERSION.SDK_INT < 28) { finish(); return }
        runtime = AbemaMetadataRuntimeProcess.get(this)
        intent = android.content.Intent()
        val host = LinearLayout(this).apply { orientation = LinearLayout.VERTICAL }
        ViewCompat.setOnApplyWindowInsetsListener(host) { view, insets ->
            val bars = insets.getInsets(WindowInsetsCompat.Type.systemBars() or WindowInsetsCompat.Type.displayCutout())
            view.setPadding(bars.left, bars.top, bars.right, bars.bottom); insets
        }
        host.addView(net.fstab.tachiai.feature.presentation.nativePageHeading(this, "ABEMA guest preparation", "Back to access cases", ::finish))
        host.addView(TextView(this).apply {
            text = "Debug only · Select a saved ABEMA provider and explicitly prepare or verify a fresh guest using its saved route. No account login or playback. Cookies are disabled."
        })
        status = TextView(this).apply { text = "Loading saved providers. No provider request has started." }; host.addView(status)
        approval = LinearLayout(this).apply { orientation = LinearLayout.VERTICAL }; host.addView(approval)
        choose = Spinner(this).apply { isEnabled = false }; host.addView(choose)
        start = Button(this).apply { text = "Prepare guest"; isEnabled = false
            setOnClickListener { begin(AbemaMetadataRuntimeOperation.GUEST_ONLY) } }; host.addView(start)
        verifyProfile = Button(this).apply { text = "Verify guest profile"; isEnabled = false
            setOnClickListener { begin(AbemaMetadataRuntimeOperation.VERIFY_PROFILE) } }; host.addView(verifyProfile)
        verifyEpisode = Button(this).apply { text = "Verify guest episode metadata"; isEnabled = false
            setOnClickListener { begin(AbemaMetadataRuntimeOperation.VERIFY_EPISODE) } }; host.addView(verifyEpisode)
        verifyChallenge = Button(this).apply { text = "Verify device authorization challenge"; isEnabled = false
            setOnClickListener { begin(AbemaMetadataRuntimeOperation.VERIFY_DEVICE_AUTHORIZATION) } }; host.addView(verifyChallenge)
        observeToken = Button(this).apply { text = "Observe one device-token response"; isEnabled = false
            setOnClickListener { begin(AbemaMetadataRuntimeOperation.OBSERVE_DEVICE_TOKEN) } }; host.addView(observeToken)
        signIn = Button(this).apply { text = "Try ABEMA device sign-in"; isEnabled = false
            setOnClickListener { beginTrial() } }; host.addView(signIn)
        oneTimeSignIn = Button(this).apply { text = "Try ABEMA ID and one-time password sign-in"; isEnabled = false
            setOnClickListener { showOneTimeForm() } }; host.addView(oneTimeSignIn)
        host.addView(Button(this).apply { text = "Stop"; setOnClickListener { cancel() } })
        page = ScrollView(this).apply { addView(host) }; setContentView(page)
        worker.execute {
            try {
                val saved = providerInstanceStore(applicationContext).read { legacyProviderSettings(applicationContext) }
                    .filter { it.service == PrototypeService.ABEMA }
                handler.post {
                    if (!isFinishing && !isDestroyed) {
                        instances = saved
                        choose.adapter = ArrayAdapter(this, android.R.layout.simple_spinner_dropdown_item,
                            saved.map { "${net.fstab.tachiai.presentation.providerDisplayNames(it).inline} · ${it.setup.route?.title ?: "Route needs review"}" })
                        status.text = if (saved.isEmpty()) "No saved ABEMA provider available." else
                            "Ready. Preparing a guest does not connect an existing account."
                        controls()
                    }
                }
            } catch (error: Exception) {
                FailureDiagnostics.create(applicationContext).report(FailureStage.CATALOG_LOAD, error)
                handler.post { if (!isDestroyed) status.text = "Saved providers could not be read. Close and reopen." }
            }
        }
    }
    private fun controls() {
        if (!::start.isInitialized || !::runtime.isInitialized) return
        start.isEnabled = foreground.get() && instances.isNotEmpty() && !runtime.unavailable && trialOwner == null
        signIn.isEnabled = start.isEnabled && !trialCleanupFailed
        oneTimeSignIn.isEnabled = signIn.isEnabled
        verifyProfile.isEnabled = start.isEnabled; verifyEpisode.isEnabled = start.isEnabled
        verifyChallenge.isEnabled = start.isEnabled; observeToken.isEnabled = start.isEnabled; choose.isEnabled = start.isEnabled
    }
    private fun outcome(category: String) {
        logDiagnostic(Log.DEBUG, DiagnosticTag.EXPERIMENT_ABEMA_GUEST, DiagnosticKey.OUTCOME to category)
        status.text = when (category) {
            "PREPARED" -> "Guest prepared. No existing account is connected; the transient guest has been discarded."
            "GUEST_PROFILE_BOUND" -> "Guest profile identity verified. No existing account is connected; the transient guest and profile have been discarded."
            "EXACT_EPISODE_METADATA" -> "Exact episode metadata verified. The transient guest and metadata have been discarded; no account or playback is connected."
            "CHALLENGE_VALIDATED_AND_DISCARDED" -> "Device challenge response validated and discarded. No approval page was opened and no existing account is connected."
            "ENDING" -> "Ending guest preparation and confirming route cleanup."
            "PREPARING" -> "Preparing guest through the selected provider route."
            "CLEANUP_FAILED" -> "Cleanup could not be confirmed. Further attempts are blocked in this process."
            else -> "Guest preparation ended: $category. No account is connected."
        }
    }
    private fun begin(operation: AbemaMetadataRuntimeOperation) {
        val selected = instances.getOrNull(choose.selectedItemPosition) ?: return
        val active = UUID.randomUUID().toString().replace("-", "")
        nonce = active
        val accepted = runtime.start(AbemaMetadataRuntimeRequest(selected.id, operation, nonce = active,
            deadlineElapsedMs = SystemClock.elapsedRealtime() + 45_000, canRemainActive = { foreground.get() }),
            progress = { if (!isDestroyed && nonce == active) { outcome(it); controls() } },
            completed = { if (!isDestroyed && nonce == active) { nonce = null; outcome(it.category); controls() } })
        if (accepted) logDiagnostic(Log.DEBUG, DiagnosticTag.EXPERIMENT_ABEMA_GUEST, DiagnosticKey.ROUTE_MODE to (selected.setup.route?.mode?.name ?: "UNSET"))
        else nonce = null
        controls()
    }
    private fun readOwner(id: String, expectedProof: String? = null): AbemaCatalogRouteOwner {
        val context = applicationContext
        return captureAbemaCatalogRouteOwner(id, { providerInstanceStore(context).read { legacyProviderSettings(context) } },
            { connectionProfileStore(context).snapshot(it) }, expectedProof)
    }
    // One challenge through the isolated runtime; its confirmed end starts the trial.
    private fun beginTrial() {
        val selected = instances.getOrNull(choose.selectedItemPosition) ?: return
        if (trialOwner != null || trialCleanupFailed) return
        signIn.isEnabled = false; approval.removeAllViews()
        worker.execute {
            val owner = runCatching { readOwner(selected.id) }.getOrNull()
            handler.post {
                if (isDestroyed || trialOwner != null) return@post
                if (owner == null) { status.text = "The provider's saved route could not be read. Nothing was requested."; controls(); return@post }
                val active = UUID.randomUUID().toString().replace("-", "")
                nonce = active; trialOwner = owner
                val accepted = runtime.start(AbemaMetadataRuntimeRequest(selected.id, AbemaMetadataRuntimeOperation.PREPARE_ACCOUNT_LINK,
                    nonce = active, expectedOwnerProof = owner.proof(),
                    deadlineElapsedMs = SystemClock.elapsedRealtime() + 45_000, canRemainActive = { foreground.get() }),
                    progress = { if (!isDestroyed && nonce == active) { outcome(it); controls() } },
                    completed = {
                        if (!isDestroyed && nonce == active) {
                            nonce = null
                            val link = it.deviceLink
                            if (link == null) { trialOwner = null; outcome(it.category) } else awaitApproval(owner, link)
                            controls()
                        }
                    })
                if (!accepted) { nonce = null; trialOwner = null }
                controls()
            }
        }
    }
    private fun awaitApproval(owner: AbemaCatalogRouteOwner, link: AbemaDeviceLink) {
        status.text = "Waiting for approval. Stop ends the trial."
        // A rotation or a sleeping screen would end or pause the trial.
        requestedOrientation = ActivityInfo.SCREEN_ORIENTATION_LOCKED
        window.addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
        showApproval(link.challenge)
        val active = AbemaDeviceLinkTrial(link,
            ownerCurrent = { runCatching { readOwner(owner.instance.id, owner.proof()).sameOwnership(owner) }.getOrDefault(false) },
            foreground = foreground::get, elapsedMs = SystemClock::elapsedRealtime, wallMs = System::currentTimeMillis,
            asked = { count -> handler.post { if (trial != null) status.text = "Waiting for approval. Token requests: $count. Stop ends the trial." } },
            createTransport = { gate -> OwnedAbemaAccountTransport(owner.profile, gate, { trialCleanupFailed = true }) })
        trial = active
        worker.execute {
            val report = active.run()
            if (!report.cleanupConfirmed) trialCleanupFailed = true
            logDiagnostic(Log.DEBUG, DiagnosticTag.EXPERIMENT_ABEMA_GUEST, DiagnosticKey.OUTCOME to report.end.name)
            handler.post {
                trial = null; trialOwner = null
                if (isDestroyed) return@post
                approval.removeAllViews()
                window.clearFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
                requestedOrientation = ActivityInfo.SCREEN_ORIENTATION_UNSPECIFIED
                status.text = abemaDeviceLinkReportText(report)
                page.smoothScrollTo(0, 0); controls()
            }
        }
    }
    // The code, its link and its QR code live only in these views.
    private fun showApproval(challenge: AbemaDeviceChallenge) {
        fun text(value: String, size: Float = 16f) = approval.addView(TextView(this).apply { text = value; textSize = size })
        approval.removeAllViews()
        text("Before opening the link: the browser or ABEMA app that approves probably needs its own Japan connection, " +
            "and should already be signed in to the ABEMA account you want to try. This device's saved route is not used by its browser. " +
            "Approving lets this one temporary trial sign in as that account and renew it once with the cookies ABEMA sets, kept only in memory.")
        text("Scan with the phone that will approve:")
        val qr = abemaDeviceLinkQr(challenge.verificationUri)
        val pixels = IntArray(qr.width * qr.height) { if (qr[it % qr.width, it / qr.width]) Color.BLACK else Color.WHITE }
        val image = createBitmap(qr.width, qr.height, Bitmap.Config.ARGB_8888).apply { setPixels(pixels, 0, width, 0, 0, width, height) }
        val size = (280 * resources.displayMetrics.density).toInt()
        approval.addView(ImageView(this).apply {
            setImageDrawable(image.toDrawable(resources).apply { isFilterBitmap = false })
            scaleType = ImageView.ScaleType.FIT_CENTER; contentDescription = "QR code for ABEMA's approval page"
        }, LinearLayout.LayoutParams(size, size))
        text("Code"); text(challenge.userCode, 32f)
        approval.addView(Button(this).apply { text = "Open link in this device's browser"; setOnClickListener {
            try { startActivity(Intent(Intent.ACTION_VIEW, challenge.verificationUri.toUri()).addCategory(Intent.CATEGORY_BROWSABLE)) }
            catch (_: ActivityNotFoundException) { status.text = "No browser is available for the link." }
            catch (_: SecurityException) { status.text = "The link could not be opened." }
        } })
        page.smoothScrollTo(0, 0)
    }
    // Two fields in the approval area (#2040). The password is masked, kept
    // from autofill and keyboard learning, and cleared as the trial starts.
    private fun showOneTimeForm() {
        if (trialOwner != null || trialCleanupFailed) return
        approval.removeAllViews()
        fun text(value: String) = approval.addView(TextView(this).apply { text = value })
        fun field(label: String, type: Int) = EditText(this).apply {
            hint = label; isSingleLine = true; inputType = type
            importantForAutofill = View.IMPORTANT_FOR_AUTOFILL_NO_EXCLUDE_DESCENDANTS
            imeOptions = EditorInfo.IME_FLAG_NO_PERSONALIZED_LEARNING
        }.also { approval.addView(it) }
        text("On a phone or computer signed in to ABEMA, open Account management (アカウント管理) → Issue one-time password " +
            "(ワンタイムパスワード発行) and set 6 to 10 letters and digits. It works once, for 10 minutes. Enter the ID shown there and that password here.")
        text("Signing in prepares one temporary guest through the saved route, sends the ID and password once and renews once with " +
            "the cookie ABEMA sets, kept only in memory. Nothing is saved or retried.")
        text("ABEMA ID")
        val id = field("ABEMA ID", InputType.TYPE_CLASS_TEXT or InputType.TYPE_TEXT_FLAG_NO_SUGGESTIONS)
        text("One-time password")
        val password = field("One-time password", InputType.TYPE_CLASS_TEXT or InputType.TYPE_TEXT_VARIATION_PASSWORD)
        approval.addView(Button(this).apply { text = "Sign in"; setOnClickListener { beginOneTimeTrial(id, password) } })
        approval.addView(Button(this).apply { text = "Cancel"; setOnClickListener {
            password.text.clear(); id.text.clear(); approval.removeAllViews(); status.text = "Nothing was sent."
        } })
        id.requestFocus()
    }
    // A fresh guest through the isolated runtime's challenge-free account
    // validation purpose; its confirmed end sends the one sign-in.
    private fun beginOneTimeTrial(idField: EditText, passwordField: EditText) {
        val selected = instances.getOrNull(choose.selectedItemPosition) ?: return
        if (trialOwner != null || trialCleanupFailed) return
        val id = idField.text.toString(); val password = passwordField.text.toString()
        if (!abemaOneTimeSignInFieldValid(AbemaOneTimeSignInField.ID, id) ||
            !abemaOneTimeSignInFieldValid(AbemaOneTimeSignInField.PASSWORD, password)) {
            status.text = "Enter the ABEMA ID and a one-time password of 6 to 10 letters and digits. Nothing was sent."; return
        }
        passwordField.text.clear(); idField.text.clear(); approval.removeAllViews()
        oneTimeSignIn.isEnabled = false; signIn.isEnabled = false
        status.text = "Preparing a temporary guest. Stop ends the trial before anything is sent."
        worker.execute {
            val owner = runCatching { readOwner(selected.id) }.getOrNull()
            handler.post {
                if (isDestroyed || trialOwner != null) return@post
                if (owner == null) { status.text = "The provider's saved route could not be read. Nothing was sent."; controls(); return@post }
                val active = UUID.randomUUID().toString().replace("-", "")
                nonce = active; trialOwner = owner
                val accepted = runtime.start(AbemaMetadataRuntimeRequest(selected.id, AbemaMetadataRuntimeOperation.PREPARE_ACCOUNT_VALIDATION,
                    nonce = active, expectedOwnerProof = owner.proof(),
                    deadlineElapsedMs = SystemClock.elapsedRealtime() + 45_000, canRemainActive = { foreground.get() }),
                    progress = { if (!isDestroyed && nonce == active) { outcome(it); controls() } },
                    completed = {
                        if (!isDestroyed && nonce == active) {
                            nonce = null
                            val guest = it.accountValidation
                            if (guest == null) { trialOwner = null; outcome(it.category); status.append("\nThe ID and password were not sent.") }
                            else signInOnce(owner, guest.guestId, guest.guestBearer, id, password)
                            controls()
                        }
                    })
                if (!accepted) { nonce = null; trialOwner = null; status.text = "The guest could not be prepared now. Nothing was sent." }
                controls()
            }
        }
    }
    private fun signInOnce(owner: AbemaCatalogRouteOwner, guestId: String, guestBearer: String, id: String, password: String) {
        status.text = "Signing in once. Stop ends the trial."
        val active = AbemaOneTimePasswordTrial(guestId, guestBearer,
            ownerCurrent = { runCatching { readOwner(owner.instance.id, owner.proof()).sameOwnership(owner) }.getOrDefault(false) },
            wallMs = System::currentTimeMillis,
            createTransport = { gate -> OwnedAbemaAccountTransport(owner.profile, gate, { trialCleanupFailed = true }) })
        oneTimeTrial = active
        worker.execute {
            val report = active.run(id, password)
            if (!report.cleanupConfirmed) trialCleanupFailed = true
            logDiagnostic(Log.DEBUG, DiagnosticTag.EXPERIMENT_ABEMA_GUEST, DiagnosticKey.OUTCOME to report.end.name)
            handler.post {
                oneTimeTrial = null; trialOwner = null
                if (isDestroyed) return@post
                status.text = abemaOneTimePasswordReportText(report)
                page.smoothScrollTo(0, 0); controls()
            }
        }
    }
    private fun stopTrial() {
        oneTimeTrial?.let { active ->
            active.stop()
            Thread({ runCatching { active.cancelRequest() } }, "abema-one-time-password-stop").start()
        }
        val active = trial ?: return
        active.stop()
        Thread({ runCatching { active.cancelRequest() } }, "abema-device-link-stop").start()
    }
    private fun cancel() { nonce?.let(runtime::cancel); stopTrial() }
    private fun refreshAdmission() {
        controls()
        if (foreground.get() && ::runtime.isInitialized && runtime.unavailable && !isDestroyed)
            handler.postDelayed(::refreshAdmission, 500)
    }
    override fun onResume() { super.onResume(); foreground.set(true); refreshAdmission() }
    override fun onPause() {
        foreground.set(false)
        // The trial waits for approval while a browser is in front; only Stop ends it.
        if (::runtime.isInitialized) nonce?.let(runtime::cancel)
        controls(); super.onPause()
    }
    override fun onDestroy() { if (::runtime.isInitialized) cancel(); worker.shutdown(); handler.removeCallbacksAndMessages(null); super.onDestroy() }
    // Per process: an uncertain route cleanup blocks further trials.
    private companion object { @Volatile var trialCleanupFailed = false }
}
