package net.fstab.tachiai.platform.media

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.media.AudioAttributes
import android.media.AudioFocusRequest
import android.media.AudioManager
import android.os.Handler
import android.os.Looper

// One foreground presentation owns focus, not one request per player. Any loss
// pauses the group; gain never restarts it without another explicit Play.
// onOutputLost, if given, hears that the audio output in use went away
// (headphones unplugged, Bluetooth gone; #1659). The players leave it alone,
// so that one never pauses without the other.
internal class NativePlaybackAudioGroup(context: Context, private val onOutputLost: (() -> Unit)? = null,
    private val onLoss: () -> Unit) : AutoCloseable {
    private val context = context.applicationContext
    private val manager = this.context.getSystemService(AudioManager::class.java)
    private var closed = false
    private var granted = false
    private val request = AudioFocusRequest.Builder(AudioManager.AUDIOFOCUS_GAIN)
        .setAudioAttributes(AudioAttributes.Builder().setUsage(AudioAttributes.USAGE_MEDIA)
            .setContentType(AudioAttributes.CONTENT_TYPE_MOVIE).build())
        .setWillPauseWhenDucked(true)
        .setAcceptsDelayedFocusGain(false)
        .setOnAudioFocusChangeListener({ change ->
            if (!closed && change != AudioManager.AUDIOFOCUS_GAIN) {
                granted = false
                onLoss()
            }
        }, Handler(Looper.getMainLooper())).build()

    private val output = onOutputLost?.let { lost ->
        object : BroadcastReceiver() {
            override fun onReceive(context: Context, intent: Intent) {
                if (!closed && intent.action == AudioManager.ACTION_AUDIO_BECOMING_NOISY) lost()
            }
        // Only the system may send this broadcast, so it needs no export flag.
        }.also { this.context.registerReceiver(it, IntentFilter(AudioManager.ACTION_AUDIO_BECOMING_NOISY)) }
    }

    fun acquire(): Boolean {
        check(Looper.myLooper() == Looper.getMainLooper())
        if (closed) return false
        if (!granted) granted = manager.requestAudioFocus(request) == AudioManager.AUDIOFOCUS_REQUEST_GRANTED
        return granted
    }

    fun release() {
        if (closed) return
        granted = false
        manager.abandonAudioFocusRequest(request)
    }

    override fun close() {
        if (closed) return
        release()
        closed = true
        output?.let(context::unregisterReceiver)
    }
}
