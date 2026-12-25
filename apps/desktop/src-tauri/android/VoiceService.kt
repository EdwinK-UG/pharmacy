package ug.dawa.pharmacy.pos

import android.app.Service
import android.content.ComponentCallbacks2
import android.content.Intent
import android.content.res.AssetFileDescriptor
import android.os.Binder
import android.os.IBinder
import android.os.Parcel
import android.os.ParcelFileDescriptor
import android.os.Process
import java.io.DataInputStream
import java.io.DataOutputStream
import java.io.File
import java.io.FileInputStream
import java.io.FileOutputStream
import java.util.concurrent.Executors
import java.util.concurrent.atomic.AtomicInteger

/**
 * Voice Sale's engine (apps/voice), in an Android process of its own. It needs a few hundred
 * megabytes while it listens: if the phone runs short, Android ends this process and not the till.
 *
 * Only this app can reach it. Each call brings one end of a private socket pair, so a recording is
 * never held up by Android's limit for messages, and an engine that stops shows as a closed line.
 * Recordings stay in memory and are gone with the process.
 */
class VoiceService : Service() {
    private external fun start(file: Int, offset: Long, length: Long)
    private external fun ask(path: ByteArray, hint: ByteArray, body: ByteArray): ByteArray

    // Kept open: the model is read from the installed app when the first recording starts.
    private lateinit var model: AssetFileDescriptor
    private val calls = Executors.newCachedThreadPool()
    private val open = AtomicInteger()

    override fun onCreate() {
        super.onCreate()
        System.loadLibrary(if (fast()) "dawa_voice_fast" else "dawa_voice")
        model = assets.openFd(MODEL)
        start(model.parcelFileDescriptor.fd, model.startOffset, model.length)
    }

    /** Whether this processor has the instructions the faster library is built with. */
    private fun fast(): Boolean {
        val features = File("/proc/cpuinfo").readLines()
            .firstOrNull { it.startsWith("Features") || it.startsWith("flags") }
            ?.substringAfter(':')?.trim()?.split(' ').orEmpty()
        return features.containsAll(listOf("asimddp", "asimdhp", "fphp")) ||
            features.containsAll(listOf("avx2", "fma", "f16c", "bmi2"))
    }

    private val door = object : Binder() {
        override fun onTransact(code: Int, data: Parcel, reply: Parcel?, flags: Int): Boolean {
            if (code != CALL) return super.onTransact(code, data, reply, flags)
            val line = data.readFileDescriptor() ?: return false
            open.incrementAndGet()
            calls.execute {
                try {
                    line.use { answer(it) }
                } catch (_: Exception) {
                    // The till is gone, or it sent half a call.
                } finally {
                    open.decrementAndGet()
                }
            }
            return true
        }
    }

    private fun answer(line: ParcelFileDescriptor) {
        val input = DataInputStream(FileInputStream(line.fileDescriptor).buffered())
        val parts = List(3) { ByteArray(input.readInt()).also { input.readFully(it) } }
        val answer = ask(parts[0], parts[1], parts[2])
        val output = DataOutputStream(FileOutputStream(line.fileDescriptor).buffered())
        output.writeInt(answer.size)
        output.write(answer)
        output.flush()
    }

    override fun onBind(intent: Intent): IBinder = door

    /** The till is in the background or closed. Ending the process gives back all of its memory. */
    override fun onUnbind(intent: Intent): Boolean {
        Process.killProcess(Process.myPid())
        return false
    }

    override fun onTrimMemory(level: Int) {
        super.onTrimMemory(level)
        if (level >= ComponentCallbacks2.TRIM_MEMORY_RUNNING_CRITICAL && open.get() == 0)
            Process.killProcess(Process.myPid())
    }

    companion object {
        const val MODEL = "voice/ggml-small.en-q5_0.bin"
        const val CALL = IBinder.FIRST_CALL_TRANSACTION
    }
}
