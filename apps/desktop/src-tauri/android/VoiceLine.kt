package ug.dawa.pharmacy.pos

import android.app.ActivityManager
import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.content.ServiceConnection
import android.os.Handler
import android.os.IBinder
import android.os.Looper
import android.os.Parcel
import android.os.ParcelFileDescriptor
import android.os.Process
import android.os.SystemClock
import android.system.ErrnoException
import android.system.Os
import android.system.OsConstants
import java.io.DataInputStream
import java.io.DataOutputStream
import java.io.FileInputStream
import java.io.FileOutputStream
import java.io.IOException
import java.util.concurrent.CompletableFuture
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean

/** The till's end of [VoiceService]: whether this phone can run it, and the calls to it. */
class VoiceLine(private val context: Context) {
    private var link: Link? = null
    private var calls = 0
    private var away = false
    private val clock = Handler(Looper.getMainLooper())
    private val leave = Runnable { synchronized(this) { if (away && calls == 0) hangUp(link) } }
    private val manager = context.getSystemService(Context.ACTIVITY_SERVICE) as ActivityManager
    /** Until then the engine still holds the model, so it already has the memory it needs. */
    @Volatile private var warmUntil = 0L
    /**
     * The engine ended while the till was in use, most likely because the phone ran short of memory. From
     * then on it keeps its speech model small, until the app starts again (apps/voice/android/wide.h).
     */
    @Volatile private var careful = false

    /** The engine did not answer in time. */
    class TooSlow : IOException("slow")

    /** One started engine. Late news of an old one cannot touch a newer one. */
    private inner class Link : ServiceConnection {
        val door = CompletableFuture<IBinder>()

        override fun onServiceConnected(name: ComponentName, service: IBinder) {
            door.complete(service)
        }

        override fun onServiceDisconnected(name: ComponentName) = lost(this)
        override fun onBindingDied(name: ComponentName) = lost(this)
    }

    /** Why Voice Sale cannot run here, as one of the words in pos/phone-voice.ts, or null. */
    fun problem(): String? {
        if (!Process.is64Bit()) return "processor"
        try {
            context.assets.openFd(VoiceService.MODEL).close()
        } catch (_: IOException) {
            return "missing"
        }
        val memory = ActivityManager.MemoryInfo()
        manager.getMemoryInfo(memory)
        if (manager.isLowRamDevice || memory.totalMem < SMALLEST_PHONE) return "smallPhone"
        val warm = SystemClock.elapsedRealtime() < warmUntil
        if (!warm && (memory.lowMemory || memory.availMem - memory.threshold < NEEDED)) return "busyPhone"
        return null
    }

    /** Android ended it, or it failed. The next call starts a new one. */
    @Synchronized
    private fun lost(used: Link) {
        if (link === used && !away) careful = true
        hangUp(used)
    }

    /** Ends the engine that [used] leads to. A newer one, started meanwhile, is left alone. */
    @Synchronized
    private fun hangUp(used: Link?) {
        if (used == null || link !== used) return
        link = null
        warmUntil = 0L
        used.door.completeExceptionally(IOException("stopped"))
        try {
            context.unbindService(used)
        } catch (_: IllegalArgumentException) {
            // Already gone.
        }
        // It ends itself when it hears that nobody needs it. One that hangs does not hear it.
        manager.runningAppProcesses
            ?.filter { it.processName == context.packageName + ":voice" }
            ?.forEach { Process.killProcess(it.pid) }
    }

    @Synchronized
    private fun connect(): Link {
        calls++
        link?.let { return it }
        val next = Link()
        link = next
        // Android rates the engine just below the till: it runs at normal speed and goes first.
        if (!context.bindService(Intent(context, VoiceService::class.java), next,
                Context.BIND_AUTO_CREATE)) next.door.completeExceptionally(IOException("not started"))
        return next
    }

    /** The till went to the background. An order that is being read may finish: it is many calls. */
    @Synchronized
    fun rest() {
        away = true
        leaveSoon()
    }

    @Synchronized
    fun wake() {
        away = false
        clock.removeCallbacks(leave)
    }

    private fun leaveSoon() {
        clock.removeCallbacks(leave)
        clock.postDelayed(leave, LINGER_MS)
    }

    @Synchronized
    private fun done() {
        calls--
        if (away && calls == 0) leaveSoon()
    }

    /** Not on the main thread. Throws when the engine could not start or stopped half way. */
    fun ask(path: String, hint: String, body: ByteArray): ByteArray {
        var used: Link? = null
        val late = AtomicBoolean()
        var giveUp: Runnable? = null
        try {
            used = connect()
            val service = used.door.get(START_SECONDS, TimeUnit.SECONDS)
            val (mine, theirs) = ParcelFileDescriptor.createReliableSocketPair()
            mine.use {
                // Shutting the line ends a read that is waiting. Closing it from here would not.
                giveUp = Runnable {
                    late.set(true)
                    try {
                        Os.shutdown(mine.fileDescriptor, OsConstants.SHUT_RDWR)
                    } catch (_: ErrnoException) {
                        // Just closed: the answer came at the last moment.
                    }
                }.also { clock.postDelayed(it, READ_MS) }
                theirs.use {
                    val data = Parcel.obtain()
                    try {
                        data.writeFileDescriptor(theirs.fileDescriptor)
                        check(service.transact(VoiceService.CALL, data, null, IBinder.FLAG_ONEWAY))
                    } finally {
                        data.recycle()
                    }
                }
                val output = DataOutputStream(FileOutputStream(mine.fileDescriptor).buffered())
                val how = if (hint.isEmpty() && careful) "narrow" else hint
                for (part in listOf(path.toByteArray(), how.toByteArray(), body)) {
                    output.writeInt(part.size)
                    output.write(part)
                }
                output.flush()
                val input = DataInputStream(FileInputStream(mine.fileDescriptor).buffered())
                val size = input.readInt()
                if (size !in 3..LONGEST_ANSWER) throw IOException("not an answer")
                val answer = ByteArray(size).also { input.readFully(it) }
                // Answered 200 to anything about an order: the model is loaded.
                if (path != "/ready" && answer[0].toInt() == 0 && answer[1].toInt() and 255 == 200)
                    warmUntil = SystemClock.elapsedRealtime() + WARM_MS
                return answer
            }
        } catch (error: Throwable) {
            // Too slow is not short of memory: the small model would only be slower.
            used?.let { if (late.get() || !it.door.isDone) hangUp(it) else lost(it) }
            throw if (late.get()) TooSlow() else error
        } finally {
            giveUp?.let(clock::removeCallbacks)
            done()
        }
    }

    private companion object {
        /**
         * A phone sold with 3 GB shows a little less. The engine was measured at about 350 MB. It takes
         * some 90 MB more only where that is free (apps/voice/android/wide.h).
         */
        const val SMALLEST_PHONE = 2_650_000_000L
        const val NEEDED = 450_000_000L
        const val START_SECONDS = 20L
        const val LINGER_MS = 8_000L
        /** For one piece of at most 30 seconds. The page itself gives up after 90. */
        const val READ_MS = 85_000L
        /** The engine drops the model after ten minutes without an order (apps/voice/main.cpp). */
        const val WARM_MS = 9 * 60_000L
        const val LONGEST_ANSWER = 4_000_000
    }
}
